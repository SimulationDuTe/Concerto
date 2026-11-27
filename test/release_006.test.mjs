import test from 'node:test'
import assert from 'node:assert/strict'
import { approveFixturePlan } from './fixtures/approve-plan.mjs'
import { registerHooks } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createTeamStore } from '../packages/concerto-core/runtime/team_store.mjs'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createCodexAdapter } from '../packages/concerto-core/connector/codex-adapter.mjs'
import { removeGitWorktree, scopesOverlap } from '../packages/concerto-core/runtime/workspace_scope.mjs'

const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/schemastery') {
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('const z = new Proxy(() => z, { get: () => z }); export default z') }
  }
  return next(specifier, context)
} })
const { apply } = await import('./helpers/desktop_host.mjs')
hook.deregister()

function createHarness({
  root,
  runtimePath = join(root, 'runtime.json'),
  team,
  definitions = null,
  workspaces = [],
  controllerImpl = null,
  toolSchemasByAgent = null,
  pluginManager = null,
} = {}) {
  const statePath = join(root, 'teams.json')
  const teamsBundleDir = join(root, 'bundle')
  if (team && !existsSync(statePath)) {
    assert.equal(createTeamStore({ statePath }).saveTeam({ team }).ok, true)
  }

  const sessions = new Map()
  const agents = new Map()
  const routes = new Map()
  const tools = new Map()
  const cleanups = []
  const attachedLog = []

  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    async create(dirPath) {
      const existing = workspaces.find((w) => w.path === dirPath)
      if (existing) return existing
      const ws = {
        id: `ws-${workspaces.length + 1}`,
        path: dirPath,
        sessionIds: [],
        async attachSession(sid) {
          ws.sessionIds.push(sid)
          attachedLog.push({ workspaceId: ws.id, sessionId: sid })
        },
      }
      workspaces.push(ws)
      return ws
    },
  }

  const agentPresets = {
    presetForSession: (s) => s?.preset ?? null,
    ...(definitions ? { definitions } : {}),
  }

  const ctx = {
    logger: { error() {}, warn() {} },
    sessions: { get: (id) => sessions.get(id), list: async () => [...sessions.values()] },
    agents: { get: (id) => agents.get(id), list: async () => [...agents.values()] },
    agentPresets,
    pluginManager,
    workspaceRegistry,
    sessionController: controllerImpl || {
      async create({ workspaceId, cwd, agentPreset }) {
        assert.ok(!(workspaceId && cwd), 'never pass both workspaceId and cwd to sessionController.create')
        const sid = `sess-${sessions.size + 1}`
        const resolvedCwd = workspaceId ? workspaces.find((w) => w.id === workspaceId)?.path : cwd
        sessions.set(sid, { id: sid, preset: agentPreset, header: resolvedCwd ? { cwd: resolvedCwd } : {} })
        agents.set(sid, { id: sid, status: 'idle', async whenIdle() {} })
        if (workspaceId) {
          const ws = workspaces.find((w) => w.id === workspaceId)
          await ws?.attachSession?.(sid)
        }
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
      schemas(agentOrScope) {
        if (typeof toolSchemasByAgent === 'function') return toolSchemasByAgent(agentOrScope)
        return []
      },
    },
  }

  apply(ctx, { statePath, runtimePath, teamsBundleDir, codexCwd: '' })

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(req, {
      method,
      url: path,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
    })
    let status, value
    const handler = routes.get(path.split('?')[0])
    assert.ok(handler, `missing route handler for ${path}`)
    await handler(req, {
      writeHead(code) { status = code },
      end(text) { value = text ? JSON.parse(text) : null },
    })
    return { status, value }
  }

  function callTool(name, sessionId, args = {}, callId = `call-${Math.random().toString(16).slice(2)}`) {
    const def = tools.get(name)
    assert.ok(def, `missing tool ${name}`)
    return def.execute(args, { callId, agent: { id: sessionId, session: sessions.get(sessionId) } })
  }

  function dispose() {
    for (const c of cleanups) {
      if (typeof c === 'function') c()
    }
  }

  return {
    root,
    runtimePath,
    teamsBundleDir,
    sessions,
    agents,
    tools,
    attachedLog,
    workspaces,
    request,
    callTool,
    dispose,
  }
}

test('0.0.6 Step 5: sequential approval requests record sequenceIndex and diffFromPrevious accurately without false duplicate warnings', () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd', 'run', {
    projectId: 'p1', teamId: 't1', teamName: 'T1', commanderId: 'c1', commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w1', source: 'external', connector: 'codex', roleKind: 'worker' }],
  })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Inspect', objective: 'Run commands and edit file', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run')
  const { executionId } = rt.startExecution('run', 'task-1', { memberId: 'w1', connectorId: 'codex', commandId: 'disp-1', sandbox: 'workspace-write', writeScope: '/repo' })

  rt.recordExecutionEvent('run', 'task-1', {
    type: 'approval.requested', requestId: 'nat-1',
    payload: { method: 'item/commandExecution/requestApproval', command: 'git status', cwd: '/repo', reason: 'Inspect git state', decisionScope: 'single' },
  }, executionId)
  rt.recordExecutionEvent('run', 'task-1', {
    type: 'approval.requested', requestId: 'nat-2',
    payload: { method: 'item/commandExecution/requestApproval', command: 'npm test', cwd: '/repo', reason: 'Run unit tests', decisionScope: 'single' },
  }, executionId)
  rt.recordExecutionEvent('run', 'task-1', {
    type: 'approval.requested', requestId: 'nat-3',
    payload: { method: 'item/fileChange/requestApproval', files: ['src/app.js'], cwd: '/repo', reason: 'Apply patch', decisionScope: 'single' },
  }, executionId)
  rt.recordExecutionEvent('run', 'task-1', {
    type: 'approval.requested', requestId: 'nat-4',
    payload: { method: 'item/fileChange/requestApproval', files: ['src/app.js'], cwd: '/repo', reason: 'Apply patch', decisionScope: 'single' },
  }, executionId)

  const [r1, r2, r3, r4] = rt.getStatus('run').requests
  assert.equal(r1.sequenceIndex, 1)
  assert.equal(r2.sequenceIndex, 2)
  assert.ok(Array.isArray(r2.diffFromPrevious) && r2.diffFromPrevious.includes('命令不同'))
  assert.equal(r2.duplicateOfRequestId, undefined)

  assert.equal(r3.sequenceIndex, 3)
  assert.ok(Array.isArray(r3.diffFromPrevious) && r3.diffFromPrevious.includes('方法不同'))
  assert.ok(r3.diffFromPrevious.includes('文件范围不同'))
  assert.equal(r3.duplicateOfRequestId, undefined)

  assert.equal(r4.sequenceIndex, 4)
  assert.equal(r4.duplicateOfRequestId, r3.requestId)
})

test('0.0.6 Step 1b: Codex reconcile inspects same-boot exited PID and never guesses stopped without threadId', async () => {
  const adapter = createCodexAdapter({ bin: process.execPath })
  const noProof = await adapter.reconcile({ backend: 'codex', pid: 999999 }, { sameHostBoot: false })
  assert.equal(noProof.confirmedStopped, false)

  const sameBootDeadPid = await adapter.reconcile({ backend: 'codex', pid: 99999999, threadId: 'thr-1' }, { sameHostBoot: true })
  assert.equal(sameBootDeadPid.checked, true)
  assert.equal(sameBootDeadPid.confirmedStopped, true)
  assert.equal(sameBootDeadPid.evidence.kind, 'codex_reconcile_stopped')

  const liveSelfPid = await adapter.reconcile({ backend: 'codex', pid: process.pid, threadId: 'thr-live' }, { sameHostBoot: true })
  assert.equal(liveSelfPid.checked, true)
  assert.equal(liveSelfPid.confirmedStopped, false)
})
