import test from 'node:test'
import assert from 'node:assert/strict'
import { approveFixturePlan } from './fixtures/approve-plan.mjs'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createTeamStore } from '../packages/concerto-core/runtime/team_store.mjs'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createTaskRunner } from '../packages/concerto-core/runtime/runner.mjs'
import { buildToolDefinitions, WORKER_TOOL_SCHEMAS, REVIEWER_TOOL_SCHEMAS } from '../packages/concerto-core/runtime/tools.mjs'
import { buildMemberSystemPrompt, WORKFLOW_SKILLS } from '../packages/concerto-core/domain/runtime_skills.mjs'

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/schemastery') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('const z = new Proxy(() => z, { get: () => z }); export default z') }
    }
    return next(specifier, context)
  },
})
const { apply: applyConcerto } = await import('./helpers/desktop_host.mjs')
hook.deregister()

function createHarness({ root, team, controllerImpl = null, adapterStart = null, askUser = null } = {}) {
  const statePath = join(root, 'teams.json')
  const runtimePath = join(root, 'runtime.json')
  const teamsBundleDir = join(root, 'bundle')
  createTeamStore({ statePath }).saveTeam({ team })

  const sessions = new Map()
  const agents = new Map()
  const routes = new Map()
  const tools = new Map()
  const cleanups = []

  const definitions = new Map()
  definitions.set(team.id, {
    generation: { key: `gen-${team.id}` },
    config: { plugins: [] },
  })
  for (const m of team.members) {
    if (m.source !== 'hosted') continue
    const presetId = `${team.id}--${m.id}`
    const plugins = m.toolProfile === 'readonly'
      ? [
          { name: '@deepseek-ai/dsh-agent-instructions', config: {} },
          { name: '@deepseek-ai/dsh-tool-fs', config: { read: true, write: false, edit: false } },
          { name: '@deepseek-ai/dsh-tool-fs-search', config: {} },
        ]
      : [
          { name: '@deepseek-ai/dsh-agent-instructions', config: {} },
          { name: process.platform === 'win32' ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash', config: {} },
          { name: '@deepseek-ai/dsh-tool-fs', config: { read: true, write: true, edit: true } },
          { name: '@deepseek-ai/dsh-tool-fs-search', config: {} },
        ]
    definitions.set(presetId, {
      generation: { key: `gen-${presetId}` },
      config: { plugins },
    })
  }

  const ctx = {
    logger: { error() {}, warn() {} },
    sessions: { get: (id) => sessions.get(id), list: async () => [...sessions.values()] },
    agents: { get: (id) => agents.get(id), list: async () => [...agents.values()] },
    agentPresets: {
      presetForSession: (s) => s?.preset ?? null,
      definitions,
    },
    sessionController: controllerImpl || {
      async create({ cwd, agentPreset }) {
        const sid = `sess-${sessions.size + 1}`
        sessions.set(sid, { id: sid, preset: agentPreset, header: cwd ? { cwd } : {} })
        agents.set(sid, { id: sid, status: 'idle', async whenIdle() {} })
        return { sessionId: sid }
      },
      async prompt() {},
    },
    get(name) { return this[name] },
    inject(services, fn) {
      assert.deepEqual(services, ['userQuestions'])
      if (askUser) fn({ userQuestions: { ask: askUser }, effect: (run) => cleanups.push(run()) })
    },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get(name) { return tools.get(name) },
      schemas(key) {
        if (String(key).includes('--r1') || String(key).includes('--r2')) return [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }]
        if (String(key).includes('--w1')) return [{ name: 'read' }, { name: 'write' }, { name: 'edit' }, { name: 'glob' }, { name: 'grep' }, { name: process.platform === 'win32' ? 'pwsh' : 'bash' }]
        return []
      },
    },
  }

  applyConcerto(ctx, { statePath, runtimePath, teamsBundleDir, codexCwd: root })

  if (adapterStart) {
    // Allow testing external connector prompt/dynamic tools through routes or custom runner directly
  }

  async function request(path, body) {
    const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(req, {
      method: body !== undefined ? 'POST' : 'GET',
      url: path,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
    })
    let status, value
    const handler = routes.get(path.split('?')[0])
    assert.ok(handler, `missing route ${path}`)
    await handler(req, {
      writeHead(code) { status = code },
      end(text) { value = text ? JSON.parse(text) : null },
    })
    return { status, value }
  }

  function callTool(name, sessionId, args = {}, callId = `call-${Math.random().toString(16).slice(2)}`) {
    const def = tools.get(name)
    assert.ok(def, `missing tool ${name}`)
    return def.execute(args, { callId, signal: new AbortController().signal, agent: { id: sessionId, session: sessions.get(sessionId) } })
  }

  function dispose() {
    for (const c of cleanups) {
      if (typeof c === 'function') c()
    }
  }

  return { root, runtimePath, statePath, teamsBundleDir, sessions, agents, tools, request, callTool, dispose }
}

test('Step 1: buildMemberSystemPrompt composes core protocol, role duties, skill index, and persona without replacing defaults', () => {
  const cmdPrompt = buildMemberSystemPrompt({
    memberId: 'c1',
    roleKind: 'commander',
    roleId: 'lead',
    persona: 'Focus on minimal safe incremental diffs and concise Chinese briefings.',
  })
  assert.match(cmdPrompt, /\[Concerto Collaboration Core\]/)
  assert.match(cmdPrompt, /\[Role Responsibilities: Commander\]/)
  assert.match(cmdPrompt, /\[Workflow Skill Index/)
  assert.match(cmdPrompt, /project-skill-authoring/)
  assert.match(cmdPrompt, /search_experience.*record_experience/)
  assert.match(cmdPrompt, /\[Configured Role Persona/)
  assert.match(cmdPrompt, /Focus on minimal safe incremental diffs/)
  assert.doesNotMatch(cmdPrompt, /\[Role Responsibilities: Worker\]/)
  assert.doesNotMatch(cmdPrompt, /\[Role Responsibilities: Reviewer\]/)

  const workerPrompt = buildMemberSystemPrompt({
    memberId: 'w1',
    roleKind: 'worker',
    toolProfile: 'coding',
    persona: 'Prefer TypeScript strict types.',
  })
  assert.match(workerPrompt, /\[Concerto Collaboration Core\]/)
  assert.match(workerPrompt, /\[Role Responsibilities: Worker\]/)
  assert.match(workerPrompt, /Prefer TypeScript strict types\./)
  assert.doesNotMatch(workerPrompt, /\[Role Responsibilities: Commander\]/)
  // Skill index must not dump full tutorial bodies
  assert.doesNotMatch(workerPrompt, /### Table \(`type: "table"`/)

  const revPrompt = buildMemberSystemPrompt({ memberId: 'r1', roleKind: 'reviewer', toolProfile: 'readonly', persona: 'Verify edge cases.' })
  assert.match(revPrompt, /\[Role Responsibilities: Reviewer\]/)
  assert.match(revPrompt, /Verify edge cases\./)
  assert.match(revPrompt, /submit_review\.verifiedExperienceRefs/)
  assert.doesNotMatch(revPrompt, /\[Role Responsibilities: Worker\]/)
})
test('Step 1 & 2: Hosted and Codex receive semantically consistent TaskAssignment prompts and complete tool schemas', async () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd-1', 'run-1', {
    projectId: 'proj-1',
    teamId: 't1',
    teamName: 'T1',
    commanderId: 'c1',
    commander: { id: 'c1', source: 'hosted' },
    requiredViews: ['mindmap:plan'],
    members: [
      { id: 'w-hosted', roleKind: 'worker', source: 'hosted', toolProfile: 'coding' },
      { id: 'w-codex', roleKind: 'worker', source: 'external', connector: 'codex' },
    ],
  })
  for (const memberId of ['w-hosted', 'w-codex']) {
    assert.equal(rt.updateMemberDuties('run-1', {
      memberId, action: 'save', expectedVersion: 0, body: 'Include keyboard checks.',
    }, { kind: 'member', id: 'c1', role: 'commander' }).ok, true)
  }
  const d1 = rt.submit({
    decisionId: 'd-dep', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Prep API', objective: 'Expose /v1/items', constraints: ['no breaking change'], acceptance: ['unit pass'], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-1')
  assert.equal(d1.ok, true)
  rt.startExecution('run-1', 'task-1', { memberId: 'w-hosted' })
  rt.submitResult({ taskId: 'task-1', executionId: rt.getTask({ taskId: 'task-1' }, 'run-1').task.executionId, summary: 'API ready', artifactRefs: ['src/api.js'], checksPassed: true }, 'run-1', { kind: 'runtime', id: 'w-hosted' })

  const d2 = rt.submit({
    decisionId: 'd-main', expectedPlanRevision: 2, action: 'create_task',
    payload: {
      title: 'Build Client',
      objective: 'Render items list',
      constraints: ['Use host CSS tokens'],
      acceptance: ['npm test passes'],
      dependsOn: ['task-1'],
      assigneeRole: 'worker',
      requiredViews: [{ type: 'checklist', id: 'verify', requiredForAcceptance: true }],
    },
  }, 'run-1')
  assert.equal(d2.ok, true)

  const deliveredPrompts = []
  let codexSchemas = []
  const runner = createTaskRunner({
    runtime: rt,
    defaultCwd: 'F:\\CodingFolder\\Concerto',
    hostedStart: async ({ prompt }) => {
      deliveredPrompts.push({ backend: 'hosted', prompt })
      return { ok: true, sessionId: 'h-sess' }
    },
    registry: {
      get: (id) => (id === 'codex' ? {
        id: 'codex',
        displayName: 'Codex',
        capabilities: { dynamicTools: true },
        start({ prompt, dynamicTools }) {
          deliveredPrompts.push({ backend: 'codex', prompt })
          codexSchemas = dynamicTools
          return { completion: Promise.resolve({ ok: true, status: 'completed', text: 'codex done' }), cancel() {} }
        },
      } : null),
    },
  })

  const skillDelivery = [{
    kind: 'workflow',
    id: 'execution-and-handoff',
    version: 1,
    contentHash: 'sha256:test',
    source: 'plugin',
    title: 'Execution',
    content: 'Follow verification steps.',
  }]

  // Dispatch to Hosted
  const rHosted = runner.dispatch({
    scope: 'run-1',
    taskId: 'task-2',
    hosted: { agentPreset: 't1--w-hosted', memberId: 'w-hosted' },
    skillDeliveries: skillDelivery,
    taskContext: 'Check dark mode contrast carefully.',
  })
  assert.equal(rHosted.ok, true)
  await new Promise((r) => setTimeout(r, 25))

  // Create a clone task for Codex to compare prompt semantics
  const d3 = rt.submit({
    decisionId: 'd-codex', expectedPlanRevision: 3, action: 'create_task',
    payload: {
      title: 'Build Client',
      objective: 'Render items list',
      constraints: ['Use host CSS tokens'],
      acceptance: ['npm test passes'],
      dependsOn: ['task-1'],
      assigneeRole: 'worker',
      requiredViews: [{ type: 'checklist', id: 'verify', requiredForAcceptance: true }],
    },
  }, 'run-1')
  assert.equal(d3.ok, true)

  const rCodex = runner.dispatch({
    scope: 'run-1',
    taskId: 'task-3',
    memberId: 'w-codex',
    connector: 'codex',
    skillDeliveries: skillDelivery,
    taskContext: 'Check dark mode contrast carefully.',
  })
  assert.equal(rCodex.ok, true)
  await new Promise((r) => setTimeout(r, 25))

  assert.equal(deliveredPrompts.length, 2)
  for (const entry of deliveredPrompts) {
    assert.match(entry.prompt, /\[Execution Identity\]/)
    assert.match(entry.prompt, /\[Task Contract\]/)
    assert.match(entry.prompt, /Objective: Render items list/)
    assert.match(entry.prompt, /Constraints: Use host CSS tokens/)
    assert.match(entry.prompt, /Acceptance: npm test passes/)
    assert.match(entry.prompt, /Dependencies: task-1/)
    assert.match(entry.prompt, /task-1 \(completed\): API ready \| refs: src\/api\.js/)
    assert.match(entry.prompt, /checklist:verify \(required for acceptance\)/)
    assert.match(entry.prompt, /\[Task Context \(Temporary Dispatch Guidance\)\]/)
    assert.match(entry.prompt, /Check dark mode contrast carefully\./)
    assert.match(entry.prompt, /execution-and-handoff@v1/)
    assert.match(entry.prompt, /\[Project Member Duties \(Frozen For This Execution\)\]/)
    assert.match(entry.prompt, /Version: v1 \| Source: member\/c1 \| Hash: [a-f0-9]{64}/)
    assert.match(entry.prompt, /Include keyboard checks\./)
    assert.match(entry.prompt, /search_experience.*record_experience/)
  }

  // Verify callable tool schemas remain complete on both Worker & Reviewer sets
  assert.ok(WORKER_TOOL_SCHEMAS.every((t) => t.name && t.inputSchema?.type === 'object'))
  assert.ok(REVIEWER_TOOL_SCHEMAS.some((t) => t.name === 'submit_review'))
  assert.ok(codexSchemas.some((t) => t.name === 'read_skill' && Array.isArray(t.inputSchema.required)))
  assert.ok(codexSchemas.some((t) => t.name === 'record_experience' && t.inputSchema.required.includes('evidenceRefs')))
  assert.ok(![...codexSchemas, ...REVIEWER_TOOL_SCHEMAS].some((t) => t.name === 'manage_member_duties'))
  assert.ok(buildToolDefinitions(null).every((d) => d.parameters?.type === 'object' && d.parameters.additionalProperties === false))
})

test('P1/P2 fixes: reviewer approval response, review unknown adjudication, pinned v1 vs v2 isolation, and review executionId binding', async () => {
  // 1) Reviewer requests approval -> user responds -> reviewer continues, binds review executionId on artifact, and submits review citing Worker executionId
  const rt = createTeamRuntime()
  rt.bindSession('cmd', 'run-rev', {
    projectId: 'p-rev',
    teamId: 't-rev',
    teamName: 'TRev',
    commanderId: 'c1',
    commander: { id: 'c1', source: 'hosted' },
    members: [
      { id: 'w1', roleKind: 'worker', source: 'external', connector: 'codex' },
      { id: 'r1', roleKind: 'reviewer', source: 'external', connector: 'codex' },
    ],
  })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Review flow', objective: 'Verify approval + pinning', constraints: [], acceptance: ['ok'], dependsOn: [], assigneeRole: 'worker', requiresReview: true },
  }, 'run-rev')
  const wExec = rt.startExecution('run-rev', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  assert.equal(wExec.ok, true)
  const v1 = rt.publishViewObject('run-rev', {
    id: 'api-contract', type: 'table', title: 'API', taskId: 'task-1', executionId: wExec.executionId,
    data: { columns: ['Route', 'Ver'], rows: [['/a', 'v1']] },
  }, { kind: 'member', id: 'w1', role: 'worker' })
  assert.equal(v1.version, 1)
  rt.settleExecution('run-rev', 'task-1', wExec.executionId, { status: 'completed', text: 'candidate ready' })
  const taskAfterWorker = rt.getTask({ taskId: 'task-1' }, 'run-rev').task
  assert.equal(taskAfterWorker.state, 'review')

  let resolveApprovalGate
  const approvalGate = new Promise((res) => { resolveApprovalGate = res })
  let deliveredAnswer = null
  const runner = createTaskRunner({
    runtime: rt,
    defaultCwd: 'F:\\CodingFolder\\Concerto',
    registry: {
      get: (id) => (id === 'codex' ? {
        id: 'codex',
        displayName: 'Codex',
        capabilities: { approval: true, dynamicTools: true },
        start({ onEvent, onToolCall }) {
          onEvent({ type: 'approval.requested', requestId: 'native-req-1', payload: { method: 'item/commandExecution/requestApproval', command: 'git diff --stat' } })
          const completion = (async () => {
            await approvalGate
            const readV1 = await onToolCall('read_view_object', { id: 'api-contract' })
            assert.equal(readV1.version, 1)
            // While reviewer is running, api-contract is updated to v2!
            const v2 = rt.patchViewObject('run-rev', {
              id: 'api-contract', expectedVersion: 1, op: 'upsert_rows', rows: [['/a', 'v2']],
            }, { kind: 'member', id: 'w1', role: 'worker' })
            assert.equal(v2.version, 2)
            // Reviewer publishes review artifact WITHOUT explicit executionId -> binds review executionId!
            const revArt = await onToolCall('publish_view_object', {
              id: 'rev-notes', type: 'table', title: 'Review Notes',
              data: { columns: ['Check', 'Result'], rows: [['v1 diff', 'ok']] },
            })
            assert.equal(revArt.ok, true)
            assert.notEqual(revArt.executionId, null)
            assert.notEqual(revArt.executionId, wExec.executionId)
            // Passing Worker's executionId to reviewer's publish_view_object must be rejected
            const wrongExecArt = await onToolCall('publish_view_object', {
              id: 'rev-notes-bad', type: 'table', title: 'Bad', executionId: wExec.executionId,
              data: { columns: ['A'], rows: [['1']] },
            })
            assert.equal(wrongExecArt.ok, false)
            assert.equal(wrongExecArt.code, 'unauthorized')
            // An optional review artifact may fail validation; it must not gate the verdict.
            const optionalFailure = await onToolCall('publish_view_object', {
              id: 'rev-notes-empty', type: 'checklist', title: 'Empty Review Notes',
              data: { items: [] },
            })
            assert.equal(optionalFailure.ok, false)
            assert.equal(optionalFailure.code, 'invalid')
            assert.match(optionalFailure.detail, /checklist\.data\.items/)
            // Reviewer submits review citing api-contract@v1 and Worker's executionId
            const revOut = await onToolCall('submit_review', {
              taskId: 'task-1',
              executionId: wExec.executionId,
              resultId: taskAfterWorker.result.resultId,
              verdict: 'pass',
              reason: 'Reviewed v1 before v2 edit',
              evidenceRefs: ['table:api-contract@v1'],
            })
            assert.equal(revOut.ok, true)
            return { ok: true, status: 'completed', text: 'review complete' }
          })()
          return {
            completion,
            async respond(reqId, ans) {
              deliveredAnswer = { reqId, ans }
              resolveApprovalGate()
            },
            cancel() {},
          }
        },
      } : null),
    },
  })

  const revDisp = runner.dispatchReview({ scope: 'run-rev', taskId: 'task-1', memberId: 'r1', connector: 'codex', commandId: 'rev-1' })
  assert.equal(revDisp.ok, true)
  const snapWaiting = rt.getStatus('run-rev')
  const revReq = snapWaiting.requests.find((r) => r.executionId === revDisp.executionId)
  assert.ok(revReq, 'reviewer approval request recorded')
  assert.equal(snapWaiting.executions.find((e) => e.executionId === revDisp.executionId).state, 'waiting_approval')

  const answered = await runner.answer('run-rev', {
    requestId: revReq.requestId,
    commandId: 'ans-rev-1',
    answer: { decision: 'accept' },
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(answered.ok, true)
  assert.deepEqual(deliveredAnswer, { reqId: 'native-req-1', ans: { decision: 'accept' } })

  await new Promise((r) => setTimeout(r, 40))
  const finalSnap = rt.getStatus('run-rev')
  const finalTask = finalSnap.tasks[0]
  assert.equal(finalTask.state, 'completed')
  assert.equal(finalTask.viewObjectVersions['api-contract'], 1)
  const pinnedApi = finalTask.review.pinnedObjectVersions.filter((p) => p.id === 'api-contract')
  assert.equal(pinnedApi.length, 1)
  assert.equal(pinnedApi[0].version, 1)
  assert.equal(finalSnap.viewObjects.find((o) => o.id === 'api-contract').version, 2)
  assert.equal(rt.readViewObject('run-rev', { id: 'api-contract', version: 1 }).data.rows[0][1], 'v1')
  // Reviewer artifact bound to review executionId
  assert.equal(finalSnap.viewObjects.find((o) => o.id === 'rev-notes').executionId, revDisp.executionId)

  // 2) Review execution settles as unknown -> sets task.needsAdjudication and supports isolated retry & confirm_failed
  const rtUnk = createTeamRuntime()
  rtUnk.bindSession('cmd-u', 'run-u', {
    projectId: 'p-u', teamId: 't-u', teamName: 'TU', commanderId: 'c1',
    commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w1', roleKind: 'worker', source: 'hosted' }, { id: 'r1', roleKind: 'reviewer', source: 'hosted', toolProfile: 'readonly' }],
  })
  rtUnk.submit({
    decisionId: 'du1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Unk review', objective: 'Check', constraints: [], acceptance: ['ok'], dependsOn: [], assigneeRole: 'worker', requiresReview: true },
  }, 'run-u')
  const wu = rtUnk.startExecution('run-u', 'task-1', { memberId: 'w1', connectorId: 'hosted:w1' })
  rtUnk.settleExecution('run-u', 'task-1', wu.executionId, { status: 'completed', text: 'candidate' })
  const ru1 = rtUnk.startReviewExecution('run-u', 'task-1', { memberId: 'r1', connectorId: 'hosted:r1', writeScope: 'F:\\repo' })
  assert.equal(ru1.ok, true)
  const settledUnk = rtUnk.settleExecution('run-u', 'task-1', ru1.executionId, { status: 'unknown', detail: 'review timed out' })
  assert.equal(settledUnk.ok, true)
  assert.equal(rtUnk.getTask({ taskId: 'task-1' }, 'run-u').task.needsAdjudication, true)
  assert.equal(rtUnk.getTask({ taskId: 'task-1' }, 'run-u').task.state, 'review')

  const adjRetry = rtUnk.adjudicate('run-u', {
    taskId: 'task-1', executionId: ru1.executionId, commandId: 'adj-iso', action: 'retry_isolated',
    reason: 'retry review in clean dir', externalEffectsReviewed: true,
  }, { kind: 'user', id: 'local-owner' }, { kind: 'fresh_directory', cwd: 'F:\\isolated-rev' })
  assert.equal(adjRetry.ok, true)
  assert.equal(adjRetry.state, 'review')
  assert.equal(rtUnk.getTask({ taskId: 'task-1' }, 'run-u').task.needsAdjudication, false)

  // Retry in quarantined dir must fail; retry in isolated dir succeeds
  const badRetry = rtUnk.startReviewExecution('run-u', 'task-1', { memberId: 'r1', connectorId: 'hosted:r1', writeScope: 'F:\\repo', commandId: 'rev-bad' })
  assert.equal(badRetry.code, 'precondition_failed')
  const ru2 = rtUnk.startReviewExecution('run-u', 'task-1', { memberId: 'r1', connectorId: 'hosted:r1', writeScope: 'F:\\isolated-rev', commandId: 'rev-iso' })
  assert.equal(ru2.ok, true)
  rtUnk.settleExecution('run-u', 'task-1', ru2.executionId, { status: 'unknown', detail: 'lost again' })
  const adjStop = rtUnk.adjudicate('run-u', {
    taskId: 'task-1', executionId: ru2.executionId, commandId: 'adj-stop', action: 'confirm_failed',
    reason: 'confirmed hosted idle',
  }, { kind: 'user', id: 'local-owner' }, { kind: 'hosted_idle', verified: true })
  assert.equal(adjStop.ok, true)
  assert.equal(adjStop.state, 'review')
  assert.equal(adjStop.executionState, 'stopped')
  assert.equal(rtUnk.getTask({ taskId: 'task-1' }, 'run-u').task.needsAdjudication, false)
})
