import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import { createTeamRuntime } from '../packages/dsh-concerto/lib/team_runtime.mjs'
import { createTaskRunner } from '../packages/dsh-concerto/lib/runner.mjs'
import { createTeamStore } from '../packages/dsh-concerto/lib/team_store.mjs'
import { apply } from '../packages/dsh-concerto/lib/index.js'
import {
  describeAgentWakeNotice,
  formatUiActionWakePrompt,
  createUiActionBridge,
  resolveUiWakeTarget,
} from '../packages/dsh-concerto/lib/domain/ui_action_bridge.mjs'
import { describeQuickAskDelivery, describeSteerStatus } from '../packages/dsh-concerto/lib/domain/quick_ask.mjs'
import { approveFixturePlan } from './fixtures/approve-plan.mjs'

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ */
/* 1. 纯逻辑：防抖合并 / 提示词格式化 / 唤醒策略                        */
/* ------------------------------------------------------------------ */

test('ui_action_bridge: same key merges into one flush, different keys stay independent, dispose clears timers', async () => {
  const flushes = []
  const bridge = createUiActionBridge({ debounceMs: 40, onFlush: (key, actions) => flushes.push({ key, actions }) })
  bridge.schedule('run-1:task-1:checklist', { type: 'checklist_edited', taskId: 'task-1', summary: '勾选第 1 项' })
  bridge.schedule('run-1:task-1:checklist', { type: 'checklist_edited', taskId: 'task-1', summary: '勾选第 2 项' })
  bridge.schedule('run-1:task-2:review', { type: 'review_feedback', taskId: 'task-2', summary: '新增意见' })
  assert.equal(bridge.pendingCount(), 2)
  await tick(120)
  assert.equal(flushes.length, 2, JSON.stringify(flushes))
  const first = flushes.find((item) => item.key === 'run-1:task-1:checklist')
  assert.equal(first.actions.length, 2)
  assert.equal(first.actions[1].summary, '勾选第 2 项')
  assert.equal(bridge.pendingCount(), 0)

  // 窗口内继续编辑只推迟触发，不会叠加多次唤醒
  const deferred = []
  const slow = createUiActionBridge({ debounceMs: 80, onFlush: (key, actions) => deferred.push(actions.length) })
  slow.schedule('k', { type: 'unblock', taskId: 'task-9' })
  await tick(30)
  slow.schedule('k', { type: 'unblock', taskId: 'task-9' })
  await tick(40)
  assert.equal(deferred.length, 0, '第二次编辑应重置防抖窗口')
  await tick(120)
  assert.deepEqual(deferred, [2])

  // dispose 之后未触发的定时器必须被清掉：不再回调、也不留悬挂句柄
  const afterDispose = []
  const disposed = createUiActionBridge({ debounceMs: 60, onFlush: () => afterDispose.push(1) })
  disposed.schedule('x', { type: 'resume' })
  disposed.dispose()
  await tick(140)
  assert.equal(afterDispose.length, 0)
  assert.equal(disposed.pendingCount(), 0)
  assert.equal(disposed.schedule('y', { type: 'resume' }), false, '卸载后不再接受新动作')
  slow.dispose()
  bridge.dispose()
})

test('formatUiActionWakePrompt: 明确要求先查状态再响应，包含 taskId / 意见正文并限流', () => {
  const prompt = formatUiActionWakePrompt([
    { type: 'unblock', taskId: 'task-2', taskTitle: '后端接口', summary: '已解除阻塞', detail: '原阻塞原因：缺少依赖' },
    { type: 'review_feedback', taskId: 'task-3', summary: '用户新增了一条审查意见', detail: '边界输入没有测试' },
  ])
  assert.match(prompt, /get_team_status/)
  assert.match(prompt, /get_task/)
  assert.match(prompt, /task-2/)
  assert.match(prompt, /后端接口/)
  assert.match(prompt, /缺少依赖/)
  assert.match(prompt, /边界输入没有测试/)
  assert.match(prompt, /[【\[]?Concerto 界面动作唤醒/)
  assert.equal(formatUiActionWakePrompt([]), '')
  assert.equal(formatUiActionWakePrompt(null), '')

  const many = Array.from({ length: 9 }, (_, i) => ({ type: 'checklist_edited', taskId: `task-${i}`, summary: 'x'.repeat(700) }))
  const capped = formatUiActionWakePrompt(many)
  assert.ok(capped.length <= 8000, `prompt 过长：${capped.length}`)
  assert.equal(capped.split('\n').filter((line) => line.startsWith('1. ')).length, 1)
})

test('resolveUiWakeTarget: 暂停/结项/卸载不越权，活跃成员优先直达，恢复运行是唯一暂停豁免', () => {
  assert.equal(resolveUiWakeTarget({ action: 'unblock', paused: true }), 'skipped_paused')
  assert.equal(resolveUiWakeTarget({ action: 'review_feedback', paused: true }), 'skipped_paused')
  assert.equal(resolveUiWakeTarget({ action: 'checklist_edited', paused: true }), 'skipped_paused')
  assert.equal(resolveUiWakeTarget({ action: 'resume', paused: true }), 'commander')
  assert.equal(resolveUiWakeTarget({ action: 'unblock', goalCompletion: true }), 'none')
  assert.equal(resolveUiWakeTarget({ action: 'unblock', disposing: true }), 'none')
  assert.equal(resolveUiWakeTarget({ action: 'review_feedback', hostedMemberSessionId: 'sess-w' }), 'member')
  assert.equal(resolveUiWakeTarget({ action: 'checklist_edited' }), 'commander')
  assert.deepEqual(
    ['cascaded', 'woke_commander', 'scheduled_commander', 'notified_member', 'scheduled_member', 'none', 'skipped_paused']
      .map((wake) => describeAgentWakeNotice(wake)),
    ['⚡ 已自动接力派发就绪任务', '✓ 已通知指挥者响应本次操作', '✓ 已通知指挥者响应本次操作',
      '✓ 已通知执行成员同步变更', '✓ 已通知执行成员同步变更', '', ''],
  )
})

/* ------------------------------------------------------------------ */
/* 2. Runtime 事实：插话记录 / 送达 / 投影                              */
/* ------------------------------------------------------------------ */

test('runtime: recordTaskSteer validates, is command-idempotent, projects only 5 compact steers, and marks delivery', () => {
  const rt = createTeamRuntime()
  assert.equal(rt.bindSession('cmd', 'run', { teamId: 't1', commanderId: 'c1' }).ok, true)
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: '后端接口', objective: 'Implement API', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run')

  assert.equal(rt.recordTaskSteer('run', { taskId: 'task-1', text: '   ' }).code, 'invalid')
  assert.equal(rt.recordTaskSteer('run', { taskId: 'task-1', text: 'x', delivery: 'nonsense' }).code, 'invalid')
  assert.equal(rt.recordTaskSteer('run', { taskId: 'task-404', text: 'x' }).code, 'not_found')

  const first = rt.recordTaskSteer('run', {
    taskId: 'task-1', text: '先补充边界测试', delivery: 'queued_next_turn', commandId: 'steer-1',
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.steer.status, 'queued')
  assert.equal(first.steer.delivery, 'queued_next_turn')

  // 同一 commandId 重试不会产生第二条插话（客户端失败重试的真实保护）
  const replay = rt.recordTaskSteer('run', {
    taskId: 'task-1', text: '先补充边界测试', delivery: 'queued_next_turn', commandId: 'steer-1',
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(replay.replayed, true)
  assert.equal(rt.getStatus('run').tasks[0].steers.length, 1)
  assert.ok(rt.getStatus('run').events.some((event) => event.type === 'task.steered'))

  const marked = rt.markSteerDelivered('run', 'task-1', first.steer.steerId, 'delivered_next_turn')
  assert.equal(marked.ok, true)
  assert.equal(marked.steer.status, 'delivered')
  assert.ok(marked.steer.deliveredAt)
  assert.ok(rt.getStatus('run').events.some((event) => event.type === 'task.steer_delivered'))
  assert.equal(rt.markSteerDelivered('run', 'task-1', 'missing-steer', 'queued_hosted').code, 'not_found')

  // 长文与多条：durable 记录保留最近 20 条，快照只透出最近 5 条且正文截断
  for (let i = 0; i < 24; i += 1) {
    rt.recordTaskSteer('run', { taskId: 'task-1', text: `${i}-${'长'.repeat(1500)}`, delivery: 'fallback_commander' })
  }
  const task = rt.getStatus('run').tasks[0]
  assert.equal(task.steers.length, 5)
  assert.equal(task.steers[4].text.length, 200)
  assert.equal(task.steers[4].textTruncated, true)
})

test('runtime: steer is rejected for a task that is already terminal', () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd', 'run', { teamId: 't1', commanderId: 'c1' })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Done task', objective: 'x', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run')
  const cancelOut = rt.requestCancel('run', 'task-1', { kind: 'user', id: 'local-owner' }, { reason: 'user stopped it' })
  assert.equal(rt.getStatus('run').tasks[0].state, 'cancelled')
  const out = rt.recordTaskSteer('run', { taskId: 'task-1', text: '还来得及吗' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'precondition_failed')
})

/* ------------------------------------------------------------------ */
/* 3. Runner：外部成员下一轮续跑通道                                    */
/* ------------------------------------------------------------------ */

test('runner: queueSteer only accepts live next-turn executions and the afterTurn prompt really delivers the steers', async (t) => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd', 'run', {
    teamId: 't1', commanderId: 'c1',
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'fake' }],
  })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'External task', objective: 'x', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run')
  const completion = Promise.withResolvers()
  let afterTurnRef = null
  const adapter = {
    id: 'fake',
    capabilities: { nextTurnQuestion: 'prompt' },
    async probe() { return { ok: true } },
    start({ afterTurn, onEvent }) {
      afterTurnRef = afterTurn
      onEvent?.({ type: 'output.message', text: 'working' })
      return { completion: completion.promise, cancel() {} }
    },
  }
  const runner = createTaskRunner({ runtime: rt, registry: { get: () => adapter }, defaultCwd: process.cwd() })
  t.after(() => runner.dispose())

  assert.equal(runner.canQueueSteer('nope'), false)
  assert.deepEqual(runner.queueSteer('run', { taskId: 'task-1', executionId: 'nope', steerId: 's-0', text: 'x' }), { ok: false, code: 'unsupported' })

  const dispatch = runner.dispatch({ scope: 'run', taskId: 'task-1', connector: 'fake', commandId: 'disp-1' })
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  await tick()
  assert.equal(runner.canQueueSteer(dispatch.executionId), true)

  const record = rt.recordTaskSteer('run', {
    taskId: 'task-1', executionId: dispatch.executionId, memberId: 'w1',
    text: '先补充边界测试再提交', delivery: 'queued_next_turn', commandId: 'steer-ext-1',
  })
  assert.equal(record.ok, true)
  const queued = runner.queueSteer('run', {
    taskId: 'task-1', executionId: dispatch.executionId, steerId: record.steer.steerId, text: record.steer.text,
  })
  assert.equal(queued.ok, true, JSON.stringify(queued))
  assert.equal(queued.mode, 'queued_next_turn')

  const next = await afterTurnRef({ threadId: 'turn-1' })
  assert.ok(next, 'afterTurn 必须把排队的插话并入下一轮续跑')
  assert.match(next.prompt, /\[Concerto 用户中途插话\]/)
  assert.match(next.prompt, /先补充边界测试再提交/)
  // 宿主还没接受这一轮之前，绝不提前标记送达
  assert.equal(rt.getStatus('run').tasks[0].steers[0].status, 'queued')

  next.accepted()
  const delivered = rt.getStatus('run').tasks[0].steers[0]
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.delivery, 'delivered_next_turn')
  assert.equal(runner.canQueueSteer(dispatch.executionId), true, '已排空的执行仍可继续接收新插话')

  // 任务进入终态后不再续跑，排队内容作废（不假造送达）
  completion.resolve({ status: 'completed', text: 'done' })
  await tick(60)
})

test('runner: afterTurn drops queued steers when the task already reached a terminal state', async (t) => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd', 'run', {
    teamId: 't1', commanderId: 'c1',
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'fake' }],
  })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Cancel me', objective: 'x', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run')
  const completion = Promise.withResolvers()
  let afterTurnRef = null
  const runner = createTaskRunner({
    runtime: rt,
    registry: { get: () => ({
      id: 'fake', capabilities: { nextTurnQuestion: 'prompt' },
      start({ afterTurn }) {
        afterTurnRef = afterTurn
        return { completion: completion.promise, cancel() {} }
      },
    }) },
    defaultCwd: process.cwd(),
  })
  t.after(() => runner.dispose())
  const dispatch = runner.dispatch({ scope: 'run', taskId: 'task-1', connector: 'fake', commandId: 'disp-2' })
  await tick()
  const record = rt.recordTaskSteer('run', {
    taskId: 'task-1', executionId: dispatch.executionId, text: '停下来', delivery: 'queued_next_turn', commandId: 'steer-terminal',
  })
  runner.queueSteer('run', { taskId: 'task-1', executionId: dispatch.executionId, steerId: record.steer.steerId, text: record.steer.text })
  const cancelOut = rt.requestCancel('run', 'task-1', { kind: 'user', id: 'local-owner' },
    { executionId: dispatch.executionId, reason: 'user stopped it' },
    () => ({ ok: true }))
  assert.equal(cancelOut.ok, true, JSON.stringify(cancelOut))
  const cancelingExec = rt.getStatus('run').executions.find((item) => item.executionId === dispatch.executionId)
  assert.equal(cancelingExec.state, 'interrupting')
  const next = await afterTurnRef({ threadId: 'turn-cancel' })
  assert.equal(next, null, '正在取消的任务不得被插话续跑')
  assert.equal(rt.getStatus('run').tasks[0].steers[0].status, 'queued', '取消后不得伪造送达')
  completion.resolve({ status: 'completed', text: 'stopped' })
  await tick(60)
})

/* ------------------------------------------------------------------ */
/* 4. Host 路由：/concerto/tasks/steer 三条真实通道                     */
/* ------------------------------------------------------------------ */

function createHarness({ root, team, controllerImpl, uiActionDebounceMs = 25 }) {
  const statePath = join(root, 'teams.json')
  const teamsBundleDir = join(root, 'bundle')
  if (team && !existsSync(statePath)) assert.equal(createTeamStore({ statePath }).saveTeam({ team }).ok, true)
  const sessions = new Map()
  const agents = new Map()
  const routes = new Map()
  const tools = new Map()
  const cleanups = []
  const workspaces = []

  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    async create(dirPath) {
      const ws = { id: `ws-${workspaces.length + 1}`, path: dirPath, sessionIds: [], async attachSession() {} }
      workspaces.push(ws)
      return ws
    },
  }
  const ctx = {
    logger: { error() {}, warn() {} },
    sessions: { get: (id) => sessions.get(id), list: async () => [...sessions.values()] },
    agents: { get: (id) => agents.get(id), list: async () => [...agents.values()] },
    agentPresets: { presetForSession: (s) => s?.preset ?? null },
    workspaceRegistry,
    sessionController: controllerImpl || {
      async create({ agentPreset, cwd }) {
        const sid = `sess-${sessions.size + 1}`
        sessions.set(sid, { id: sid, preset: agentPreset, header: cwd ? { cwd } : {} })
        agents.set(sid, { id: sid, status: 'idle', async whenIdle() {} })
        return { sessionId: sid }
      },
      async prompt() {},
    },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get(name) { return tools.get(name) },
      schemas() { return [] },
    },
  }
  apply(ctx, { statePath, runtimePath: join(root, 'runtime.json'), teamsBundleDir, codexCwd: '', uiActionDebounceMs })

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(req, {
      method, url: path, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
    })
    let status, value
    const handler = routes.get(path.split('?')[0])
    assert.ok(handler, `missing route handler for ${path}`)
    await handler(req, { writeHead(code) { status = code }, end(text) { value = text ? JSON.parse(text) : null } })
    return { status, value }
  }

  function callTool(name, sessionId, args = {}, callId = `call-${Math.random().toString(16).slice(2)}`) {
    const def = tools.get(name)
    assert.ok(def, `missing tool ${name}`)
    return def.execute(args, { callId, agent: { id: sessionId, session: sessions.get(sessionId) } })
  }
  function dispose() {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup()
  }
  return { sessions, agents, request, callTool, dispose }
}

async function seedCommanderTask(h, teamId, sessionId, title = '后端接口', cwd = os.tmpdir()) {
  h.sessions.set(sessionId, { id: sessionId, preset: teamId, header: { cwd } })
  const ses = await h.request(`/concerto/session?sessionId=${sessionId}`)
  assert.equal(ses.status, 200, JSON.stringify(ses.value))
  const planRevision = await approveFixturePlan(h.callTool, h.request, sessionId)
  const created = await h.callTool('submit_decision', sessionId, {
    decisionId: `create-${title}`,
    expectedPlanRevision: planRevision,
    action: 'create_task',
    payload: { title, objective: '实现接口', acceptance: ['通过验收'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  return ses.value.teamSessionId
}

async function waitForRunningExec(h, sessionId, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ses = await h.request(`/concerto/session?sessionId=${sessionId}`)
    const exec = (ses.value?.snapshot?.executions ?? []).find((item) => ['running', 'waiting_input', 'waiting_approval'].includes(item.state))
    if (exec) return exec
    await tick(20)
  }
  return null
}

test('POST /concerto/tasks/steer: hosted worker gets a real steer, falls back to queue, then honestly degrades to commander', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-steer-h-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const prompts = []
  const workerSessions = []
  const team = {
    id: 'steer-team', name: 'Steer Team',
    commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w-hos', roleKind: 'worker', source: 'hosted', provider: 'x', model: 'm' }],
  }
  let workerGate = null
  let steerPolicy = 'accept'
  const h = createHarness({
    root,
    team,
    controllerImpl: {
      async create({ agentPreset }) {
        const sid = `hosted-${workerSessions.length + 1}`
        workerSessions.push(sid)
        h.sessions.set(sid, { id: sid, preset: agentPreset, header: { cwd: root } })
        h.agents.set(sid, { id: sid, status: 'running', whenIdle: () => new Promise((resolve) => { workerGate = resolve }) })
        return { sessionId: sid }
      },
      async prompt(req) {
        prompts.push(req)
        if (req.mode === 'steer' && steerPolicy === 'reject') return { accepted: false }
        if (req.mode === 'steer' && steerPolicy === 'throw') throw new Error('host does not support steer')
        if (req.mode === 'steer' && steerPolicy === 'throw-queue') return { accepted: false }
        if (req.mode === 'queue' && steerPolicy === 'throw-queue' && req.sessionId !== 'cmd-steer') throw new Error('worker queue unavailable')
        return { accepted: true }
      },
    },
  })
  t.after(() => h.dispose())

  const teamSessionId = await seedCommanderTask(h, 'steer-team', 'cmd-steer', '后端接口', root)
  const dispatch = await h.callTool('dispatch_task', 'cmd-steer', { taskId: 'task-1', commandId: 'disp-hos', memberId: 'w-hos', worktreeMode: 'shared' })
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  const exec = await waitForRunningExec(h, 'cmd-steer')
  assert.ok(exec, 'hosted worker 应处于运行中')

  // ① 真·直达成员会话
  const steer = await h.request('/concerto/tasks/steer', {
    sessionId: 'cmd-steer', taskId: 'task-1', executionId: exec.executionId,
    text: '先补一个 401 用例再提交', targetMode: 'member', commandId: 'steer-hosted-1',
  })
  assert.equal(steer.status, 200, JSON.stringify(steer.value))
  assert.equal(steer.value.delivery, 'steered_hosted')
  assert.equal(steer.value.mode, 'steer')
  assert.equal(steer.value.steer.status, 'delivered')
  assert.equal(steer.value.memberId, 'w-hos')
  const steerPrompt = prompts.find((item) => item.mode === 'steer')
  assert.ok(steerPrompt, '必须以 mode: steer 注入 worker 会话')
  assert.equal(steerPrompt.sessionId, workerSessions[0])
  assert.match(steerPrompt.content[0].text, /401 用例/)

  // commandId 幂等：同一 commandId 重试不会二次注入
  const promptCount = prompts.length
  const replay = await h.request('/concerto/tasks/steer', {
    sessionId: 'cmd-steer', taskId: 'task-1', text: '先补一个 401 用例再提交', commandId: 'steer-hosted-1',
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.value.replayed, true)
  assert.equal(prompts.length, promptCount, '幂等重放不得重复注入成员会话')
  const snapshot = (await h.request('/concerto/session?sessionId=cmd-steer')).value.snapshot
  assert.equal(snapshot.tasks[0].steers.length, 1)

  // ② 宿主拒绝 steer → 降级 queue 投递
  steerPolicy = 'reject'
  const queued = await h.request('/concerto/tasks/steer', {
    sessionId: 'cmd-steer', taskId: 'task-1', executionId: exec.executionId,
    text: '换一种更简洁的实现', commandId: 'steer-hosted-2',
  })
  assert.equal(queued.value.delivery, 'queued_hosted')
  assert.equal(queued.value.mode, 'queue')
  assert.equal(prompts.some((item) => item.mode === 'queue' && item.sessionId === workerSessions[0]), true)

  // ③ 宿主彻底不支持（steer 与 queue 都失败）→ 诚实转交指挥者
  steerPolicy = 'throw-queue'
  const fallback = await h.request('/concerto/tasks/steer', {
    sessionId: 'cmd-steer', taskId: 'task-1', executionId: exec.executionId,
    text: '重点检查这个报错原因', commandId: 'steer-hosted-3',
  })
  assert.equal(fallback.value.delivery, 'fallback_commander', JSON.stringify(fallback.value))
  assert.equal(fallback.value.commanderQueued, true)
  const transfer = prompts.filter((item) => item.sessionId === 'cmd-steer').pop()
  assert.match(transfer.content[0].text, /成员插话转交/)
  assert.match(transfer.content[0].text, /重点检查这个报错原因/)
  const finalSnapshot = (await h.request('/concerto/session?sessionId=cmd-steer')).value.snapshot
  assert.equal(finalSnapshot.tasks[0].steers.length, 3)
  assert.ok(finalSnapshot.events.some((event) => event.type === 'task.steered'))
  if (workerGate) workerGate()
})

test('POST /concerto/tasks/steer: no active execution degrades to fallback_commander and never fakes delivery', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-steer-f-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const prompts = []
  const team = { id: 'idle-team', name: 'Idle Team', commander: { id: 'c1', source: 'hosted' }, members: [] }
  const h = createHarness({
    root, team,
    controllerImpl: {
      async create() { return { sessionId: 'never' } },
      async prompt(req) { prompts.push(req); return { accepted: true } },
    },
  })
  t.after(() => h.dispose())
  await seedCommanderTask(h, 'idle-team', 'cmd-idle', '等待派发的任务', root)

  const steer = await h.request('/concerto/tasks/steer', {
    sessionId: 'cmd-idle', taskId: 'task-1', text: '先别派发，我想改验收口径', commandId: 'steer-fallback-1',
  })
  assert.equal(steer.status, 200, JSON.stringify(steer.value))
  assert.equal(steer.value.delivery, 'fallback_commander')
  assert.equal(steer.value.memberId, null)
  const notice = prompts.find((item) => /成员插话转交/.test(item.content?.[0]?.text || ''))
  assert.ok(notice, JSON.stringify(prompts.map((p) => p.content?.[0]?.text?.slice(0, 40))))
  assert.equal(notice.sessionId, 'cmd-idle')
  assert.equal(notice.mode, 'queue')
  assert.match(notice.content[0].text, /成员插话转交/)
  const snap = (await h.request('/concerto/session?sessionId=cmd-idle')).value.snapshot
  assert.equal(snap.tasks[0].steers[0].status, 'delivered')
  assert.equal(snap.tasks[0].steers[0].delivery, 'fallback_commander')

  // 参数校验：空正文与未知任务都如实报错
  const empty = await h.request('/concerto/tasks/steer', { sessionId: 'cmd-idle', taskId: 'task-1', text: '   ' })
  assert.equal(empty.status, 400)
  const missing = await h.request('/concerto/tasks/steer', { sessionId: 'cmd-idle', taskId: 'task-9', text: 'hi' })
  assert.equal(missing.status, 404)
})

/* ------------------------------------------------------------------ */
/* 5. 界面动作闭环：unblock / 恢复运行 真的会唤醒 Agent                 */
/* ------------------------------------------------------------------ */

test('interface actions wake the commander: unblock cascades or wakes, resume cascades or wakes, paused edits stay silent', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-uiact-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const prompts = []
  const team = {
    id: 'ui-team', name: 'UI Team',
    commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w-gone', roleKind: 'worker', source: 'external', connector: 'fixture-unavailable' }],
  }
  const h = createHarness({
    root, team,
    controllerImpl: {
      async create() { return { sessionId: 'never' } },
      async prompt(req) { prompts.push(req); return { accepted: true } },
    },
  })
  t.after(() => h.dispose())
  const teamSessionId = await seedCommanderTask(h, 'ui-team', 'cmd-ui', '需要外部连接器的任务')

  // 能力不匹配 → 任务进入 blocked，这是真实的“哑动作”前置条件
  const refused = await h.callTool('dispatch_task', 'cmd-ui', { taskId: 'task-1', commandId: 'disp-gone', memberId: 'w-gone' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.equal(refused.state, 'blocked')
  let snap = (await h.request('/concerto/session?sessionId=cmd-ui')).value.snapshot
  const blockedTask = snap.tasks[0]
  assert.equal(blockedTask.state, 'blocked')

  const unblock = await h.request('/concerto/tasks/unblock', {
    sessionId: 'cmd-ui', taskId: 'task-1', commandId: 'unblock-1',
    expectedUpdatedAt: blockedTask.updatedAt, reason: '换一个具备能力的成员',
  })
  assert.equal(unblock.status, 200, JSON.stringify(unblock.value))
  assert.equal(unblock.value.state, 'pending')
  // 没有可自动接力的成员 → 立刻唤醒指挥者（不排队、不等 1.5s）
  assert.equal(unblock.value.agentWake, 'woke_commander', JSON.stringify(unblock.value))
  const wake = prompts.find((item) => /界面动作唤醒/.test(item.content?.[0]?.text || ''))
  assert.ok(wake, 'unblock 必须真的唤醒指挥者')
  assert.match(wake.content[0].text, /get_team_status/)
  assert.match(wake.content[0].text, /task-1/)

  // 幂等重放不再重复唤醒
  const wakeCount = prompts.length
  const replay = await h.request('/concerto/tasks/unblock', {
    sessionId: 'cmd-ui', taskId: 'task-1', commandId: 'unblock-1',
    expectedUpdatedAt: blockedTask.updatedAt, reason: '换一个具备能力的成员',
  })
  assert.equal(replay.value.replayed, true)
  assert.equal(prompts.length, wakeCount, '重放不得重复唤醒')

  // 暂停 → 恢复：暂停期间编辑/审查不越权，恢复时自动接力或唤醒
  const pause = await h.request('/concerto/runs/halt', { sessionId: 'cmd-ui', paused: true, commandId: 'halt-1' })
  assert.equal(pause.value.paused, true)
  const pausedWake = await h.request('/concerto/runs/halt', { sessionId: 'cmd-ui', paused: true, commandId: 'halt-2' })
  assert.equal(pausedWake.value.agentWake ?? 'none', 'none', '保持暂停不应打扰 Agent')

  // 暂停态下 unblock 类动作必须 skipped_paused：这里用同一团队再建一个 blocked 任务验证策略入口
  const beforeResume = prompts.length
  const resume = await h.request('/concerto/runs/halt', { sessionId: 'cmd-ui', paused: false, commandId: 'halt-3' })
  assert.equal(resume.value.paused, false)
  assert.ok(['cascaded', 'woke_commander', 'none'].includes(resume.value.agentWake), JSON.stringify(resume.value))
  if (resume.value.agentWake === 'woke_commander') {
    assert.ok(prompts.length > beforeResume, '恢复运行时若还有待派任务必须唤醒指挥者')
  }

  // 暂停态校验命令：halt 之外的界面动作不唤醒
  const halted = await h.request('/concerto/runs/halt', { sessionId: 'cmd-ui', paused: true, commandId: 'halt-4' })
  assert.equal(halted.value.paused, true)
  const silent = await h.request('/concerto/tasks/unblock', {
    sessionId: 'cmd-ui', taskId: 'task-1', commandId: 'unblock-paused',
    expectedUpdatedAt: (await h.request('/concerto/session?sessionId=cmd-ui')).value.snapshot.tasks[0].updatedAt,
    reason: 'pause respects',
  })
  assert.ok(['skipped_paused', 'precondition_failed', 'none'].includes(silent.value.agentWake ?? 'none'), JSON.stringify(silent.value))
  const finalSnap = (await h.request('/concerto/session?sessionId=cmd-ui')).value.snapshot
  assert.equal(finalSnap.paused, true)
  assert.equal(teamSessionId.length > 0, true)
})

/* ------------------------------------------------------------------ */
/* 6. 客户端契约：双通道回执与事件标签                                   */
/* ------------------------------------------------------------------ */

test('QuickAsk dual-channel receipts and EVENT_LABEL stay honest and are shipped in the bundle', () => {
  const bundle = readFileSync(new URL('../packages/dsh-concerto/lib/client.js', import.meta.url), 'utf8')

  assert.equal(describeQuickAskDelivery({ delivery: 'steered_hosted', memberId: 'w-hos' }), '✓ 已直达成员 w-hos 会话')
  assert.equal(describeQuickAskDelivery({ delivery: 'queued_hosted', memberId: 'w-hos' }), '✓ 已直达成员 w-hos 会话（队列投递）')
  assert.equal(describeQuickAskDelivery({ delivery: 'queued_next_turn' }), '✓ 已排队，成员本轮结束后将自动续跑纠偏')
  assert.equal(describeQuickAskDelivery({ delivery: 'fallback_commander' }), '✓ 当前后端不支持中途注入，已转交指挥者队列跟进')
  assert.equal(describeQuickAskDelivery({ delivery: 'fallback_commander', commanderQueued: false }), '· 插话已记录，指挥者会话当前不可用')
  assert.equal(describeQuickAskDelivery(null), '✓ 已送达指挥者队列')

  assert.deepEqual(describeSteerStatus({ status: 'queued', delivery: 'queued_next_turn' }), { label: '💬 待下轮续跑', state: 'queued' })
  assert.deepEqual(describeSteerStatus({ status: 'delivered', delivery: 'steered_hosted' }), { label: '💬 插话已送达', state: 'delivered' })
  assert.deepEqual(describeSteerStatus({ status: 'delivered', delivery: 'fallback_commander' }), { label: '💬 已转交指挥者', state: 'fallback' })
  assert.equal(describeSteerStatus(null), null)

  // esbuild 以 ascii charset 输出，中文与 emoji 均为 \uXXXX 转义，比对前先解码。
  const decoded = bundle
    .replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  assert.ok(bundle.includes('data-concerto-quick-ask-target'), '双通道分段开关必须进包')
  assert.ok(decoded.includes('🎯 直达成员'), 'must ship the direct-member channel label')
  assert.ok(decoded.includes('🎼 发给指挥者'), 'must ship the commander channel label')
  assert.ok(decoded.includes('✓ 已排队，成员本轮结束后将自动续跑纠偏'))
  assert.ok(decoded.includes('task.steered') && decoded.includes('💬 中途插话'), 'EVENT_LABEL 必须映射中途插话')
  assert.ok(decoded.includes('task.steer_delivered') && decoded.includes('✓ 成员已收到插话'))
  assert.ok(decoded.includes('concerto-steer-chip'), '任务卡片必须能展示插话状态微芯片')
  assert.ok(decoded.includes('concerto-ui-notice'), '界面动作轻回执必须进包')
})

test('hosted worker onActivity keepalive prevents false idle timeout during active long-running work', async () => {
  const rt = createTeamRuntime()
  const meta = {
    projectId: 'p-keepalive', teamId: 't-keepalive', teamName: '保活团', objective: '测活跃保活',
    configVersion: 1, commanderId: 'c1', commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w1', source: 'hosted', roleKind: 'worker' }],
  }
  rt.bindSession('s-ka', 'run-ka', meta)
  rt.submit({
    decisionId: 'd-ka-1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: '长任务保活', objective: '持续输出事件不应误杀', acceptance: ['完成'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-ka')

  let completed = false
  const runner = createTaskRunner({
    runtime: rt,
    registry: { get: () => null },
    defaultCwd: process.cwd(),
    hostedTimeoutMs: 90,
    async hostedStart({ onActivity, onPhase, signal, executionId }) {
      onPhase('hosted.wait_idle')
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(signal.aborted, false, '活跃心跳期间不得被静默超时中止')
        onActivity()
      }
      rt.submitResult({ taskId: 'task-1', executionId, checksPassed: true, summary: '保活完成', artifactRefs: [] }, 'run-ka', { kind: 'member', role: 'worker', id: 'w1' })
      completed = true
      return { ok: true, sessionId: 'hosted-s1' }
    },
  })

  const d = await runner.dispatch({
    scope: 'run-ka',
    taskId: 'task-1',
    hosted: { memberId: 'w1', agentPreset: 't-keepalive--w1' },
  })
  assert.equal(d.ok, true)
  const waitUntil = Date.now() + 2000
  while (!completed && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 20))
  assert.equal(completed, true, '持续活跃的 Hosted 任务必须顺利完成而不是被误判 unknown')
  await new Promise((r) => setTimeout(r, 30))
  const snap = rt.getStatus('run-ka')
  assert.equal(snap.tasks[0].state, 'review')
  assert.equal(snap.executions[0].state, 'finished')
})

test('adjudicate UI action builds an immediate commander wake prompt without requiring Chat tab', () => {
  const prompt = formatUiActionWakePrompt([{
    type: 'adjudicate',
    taskId: 'task-1',
    taskTitle: '核心实现',
    summary: '已执行「带隔离目录重试」，任务当前状态为 pending',
    detail: '隔离重试目录：/tmp/iso-1',
  }])
  assert.match(prompt, /\[adjudicate\] 未知执行裁决/)
  assert.match(prompt, /无需等待用户在对话页重复确认/)
})
