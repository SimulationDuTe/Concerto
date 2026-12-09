import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  createCodexAdapter,
  normalizeCodexThreadSummary,
  normalizeCodexTurnsToMessages,
} from '../packages/concerto-core/connector/codex-adapter.mjs'
import { createAcpAdapter } from '../packages/concerto-core/connector/acp-adapter.mjs'
import { createApiAdapter } from '../packages/concerto-core/connector/api-adapter.mjs'
import { buildDshHeadlessArgs, createDshAdapter } from '../packages/concerto-core/connector/dsh-adapter.mjs'
import { buildClaudeCliArgs } from '../packages/concerto-core/connector/claude-adapter.mjs'
import { resolveMcpBridgeProxyPath, resolveMcpBridgeRuntime } from '../packages/concerto-core/connector/mcp-bridge.mjs'
import { isSameFileStat } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createConnectorRegistry } from '../packages/concerto-core/connector/registry.mjs'
import { buildAgentCatalog, getCatalogAgent } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { createDesktopSessionManager } from '../packages/concerto-core/desktop/session_manager.mjs'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { WIN32_HELPER_SCRIPT } from '../packages/concerto-core/desktop/win32_bridge.mjs'
import { computeCanvasMode, defaultSurfaceMode } from '../packages/concerto-ui/desktop_canvas.js'
import {
  applySessionEvent,
  createSessionUiStateStore,
  describeResumeStatus,
  groupSessionsByProject,
  isTempProjectPath,
  shouldRestoreComposerFocus,
  shouldSubmitOnKeyDown,
} from '../packages/concerto-ui/session_view_state.js'

const codexFixture = fileURLToPath(new URL('./fixtures/app-server.mjs', import.meta.url))

test('a directory project opens conversations with different Agents without creating a team', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-project-conversations-'))
  const options = { stateDir: join(dir, 'state'), homeDir: dir, discovery: { enabled: false } }
  let server = await createDesktopServer(options)
  t.after(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const request = (path, body) => fetch(`${server.url}/concerto/desktop/${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { Authorization: `Bearer ${server.authToken}`, 'Content-Type': 'application/json' },
  })

  const missing = await request('projects', { name: '无效目录', cwd: join(dir, 'missing') })
  assert.equal(missing.status, 400)
  const created = await (await request('projects', { name: '官网改版', cwd: dir, context: '沿用现有品牌色' })).json()
  assert.equal(created.ok, true)
  assert.equal(created.project.context, '沿用现有品牌色')
  assert.equal(created.project.teamId, '')
  assert.equal(created.project.roster.commander, null)
  assert.deepEqual(created.project.mounts.allowedServers, [])
  const projectId = created.project.projectId
  const input = { scope: 'project', projectId, forceNew: true, cwd: os.tmpdir(), roleKind: 'commander' }
  const first = await (await request('sessions', { ...input, agentId: 'codex', title: '首页架构' })).json()
  const second = await (await request('sessions', { ...input, agentId: 'opencode', title: '视觉方向' })).json()
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.notEqual(first.session.id, second.session.id)
  for (const { session } of [first, second]) {
    assert.equal(session.cwd, dir)
    assert.equal(session.projectId, projectId)
    assert.equal(session.roleKind, null)
  }
  assert.equal((await request('sessions', { ...input, agentId: 'codex', projectId: 'unknown' })).status, 404)

  await server.close()
  server = await createDesktopServer(options)
  const restored = await (await request('bootstrap')).json()
  assert.equal(restored.projects.find((item) => item.projectId === projectId).context, '沿用现有品牌色')
  assert.equal(restored.teams.length, 0)
  assert.equal(restored.runs, 0)
  assert.deepEqual(new Set(restored.projectSessions.map((item) => item.id)), new Set([first.session.id, second.session.id]))
})

test('codex adapter advertises streaming + resume, emits output.delta, and handles strict thread/resume', async () => {
  const adapter = createCodexAdapter({
    timeoutMs: 3000,
    spawnProcess: (_bin, _args, options) => spawn(process.execPath, [codexFixture, 'stream_and_resume'], options),
  })
  assert.equal(adapter.capabilities.streaming, true)
  assert.equal(adapter.capabilities.resume, true)

  const events = []
  const res = await adapter.start({
    cwd: process.cwd(),
    prompt: 'hi',
    resumeSessionId: 'thread-prev-42',
    strictResume: true,
    onEvent: (ev) => events.push(ev),
  }).completion

  assert.equal(res.ok, true, res.detail)
  assert.equal(res.threadId, 'thread-prev-42')
  assert.equal(res.text, 'Hello from thread-prev-42')
  assert.deepEqual(events.filter((e) => e.type === 'output.delta').map((e) => e.delta), ['Hello ', 'from thread-prev-42'])
  assert.ok(events.some((e) => e.type === 'session.resumed' && e.threadId === 'thread-prev-42'))
  assert.ok(events.some((e) => e.type === 'execution.progress' && e.kind === 'commandExecution'))
  assert.ok(events.every((e) => !String(e.type).includes('/')))

  // strictResume=true must fail honestly instead of silently starting a fresh thread
  const failing = createCodexAdapter({
    timeoutMs: 3000,
    spawnProcess: (_bin, _args, options) => spawn(process.execPath, [codexFixture, 'resume_fail'], options),
  })
  const failEvents = []
  const failRes = await failing.start({
    cwd: process.cwd(),
    prompt: 'continue',
    resumeSessionId: 'thread-expired',
    strictResume: true,
    onEvent: (ev) => failEvents.push(ev),
  }).completion
  assert.equal(failRes.ok, false)
  assert.equal(failRes.code, 'resume_failed')
  assert.ok(failEvents.some((e) => e.type === 'session.resume_failed' && e.previousSessionId === 'thread-expired'))
})

test('ACP adapter honors strictResume failure and explicit optionId permission selection', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-acp-p6-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const mockScript = join(dir, 'mock-acp.mjs')
  writeFileSync(mockScript, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let pendingPerm = null
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id && !msg.method && pendingPerm && msg.id === pendingPerm.id) {
    pendingPerm.resolve(msg.result); pendingPerm = null; return
  }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'opencode-mock', version: '2.2.0' }, agentCapabilities: { loadSession: true } } })
  }
  if (msg.method === 'session/load') {
    if (msg.params?.sessionId === 'broken-session') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'session not found' } })
    }
    // Replay prior turn history during session/load (like OpenCode ACP v2.2.0 does) — must not bleed into the next turn!
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_HISTORY_SHOULD_NOT_BLEED' } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'oc-sess-1' } })
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', kind: 'execute', status: 'in_progress' } } })
    const perm = await new Promise((resolve) => {
      pendingPerm = { id: 77, resolve }
      send({
        jsonrpc: '2.0', id: 77, method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 't1', title: 'Run tests', kind: 'execute' },
          options: [
            { optionId: 'always-allow', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'once-allow', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })
    })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'selected:' + (perm?.outcome?.optionId || '') } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

  const adapter = createAcpAdapter({ id: 'opencode', displayName: 'OpenCode', bin: process.execPath, args: [mockScript], defaultCwd: dir })

  // strictResume fails honestly when session/load errors
  const badResume = await adapter.start({
    cwd: dir,
    prompt: 'hi',
    resumeSessionId: 'broken-session',
    strictResume: true,
  }).completion
  assert.equal(badResume.ok, false)
  assert.equal(badResume.code, 'resume_failed')

  // Explicit optionId selection & in-progress tool_call event
  const events = []
  let handle
  handle = adapter.start({
    cwd: dir,
    prompt: 'run',
    sandbox: 'workspace-write',
    approvals: 'ask',
    onEvent: (ev) => {
      events.push(ev)
      if (ev.type === 'approval.requested') {
        handle.respond(ev.requestId, { decision: 'accept', optionId: 'always-allow' }).catch(() => {})
      }
    },
  })
  const ok = await handle.completion
  assert.equal(ok.ok, true, ok.detail)
  assert.equal(ok.text, 'selected:always-allow')
  assert.ok(events.some((e) => e.type === 'execution.progress' && e.title === 'Run tests'))

  // Resumed session ignores historical replay chunks emitted during session/load
  const resumed = await adapter.start({
    cwd: dir,
    prompt: 'after reload',
    sandbox: 'read-only',
    approvals: 'decline',
    resumeSessionId: 'oc-sess-1',
    strictResume: true,
  }).completion
  assert.equal(resumed.ok, true, resumed.detail)
  assert.equal(resumed.text.includes('OLD_HISTORY_SHOULD_NOT_BLEED'), false, 'session/load replay must not pollute resumed turn output')
})

test('session_manager persists multi-turn sessions, isolates events, enforces approvals, resumes across restart, and cleans up processes', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-sessmgr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const calls = []
  const registry = createConnectorRegistry()
  registry.register({
    id: 'codex',
    displayName: 'Mock Codex',
    capabilities: { streaming: true, resume: true, approval: true, cancel: true, nextTurnQuestion: true, dynamicTools: true, midTurnQuestion: false },
    async probe() { return { ok: true } },
    start({ cwd, prompt, dynamicTools, onEvent, afterTurn, resumeSessionId }) {
      calls.push({ cwd, prompt, toolCount: dynamicTools?.length ?? 0, resumeSessionId })
      let cancelled = false
      let pendingReq = null
      const completion = (async () => {
        const sid = resumeSessionId || 'thr-live-001'
        if (resumeSessionId) onEvent({ type: 'session.resumed', threadId: sid })
        onEvent({ type: 'execution.started', threadId: sid, resumed: Boolean(resumeSessionId), nativeSessionRef: { backend: 'codex', sessionId: sid, pid: null } })
        let cur = prompt
        while (!cancelled) {
          if (cur.includes('NEED_APPROVAL')) {
            const decided = await new Promise((resolve) => {
              pendingReq = resolve
              onEvent({ type: 'approval.requested', requestId: 'req-1', payload: { command: 'npm test', method: 'item/commandExecution/requestApproval' } })
            })
            onEvent({ type: 'output.delta', delta: `approved:${decided.decision}` })
            onEvent({ type: 'output.message', text: `approved:${decided.decision}` })
          } else {
            onEvent({ type: 'output.delta', delta: `echo:${cur}` })
            onEvent({ type: 'output.message', text: `echo:${cur}` })
          }
          if (typeof afterTurn === 'function') {
            const next = await afterTurn({ threadId: sid, turnId: 't1' })
            if (next?.prompt) {
              next.accepted?.()
              cur = next.prompt
              continue
            }
          }
          return { ok: true, status: 'completed', threadId: sid, text: `echo:${cur}` }
        }
        return { ok: false, status: 'interrupted', threadId: sid }
      })()
      return {
        completion,
        async respond(_id, answer) { pendingReq?.(answer) },
        async cancel() { cancelled = true; pendingReq?.({ decision: 'decline' }) },
        dispose() { cancelled = true; pendingReq?.({ decision: 'decline' }) },
      }
    },
  })

  const mgr = createDesktopSessionManager({
    stateDir: dir,
    connectorRegistry: registry,
    catalog: buildAgentCatalog(),
    defaultCwd: dir,
    resolveProjectTools: (session) => ({
      cwd: dir,
      dynamicTools: [{ name: 'get_team_status', description: 'test', inputSchema: { type: 'object' } }],
      onToolCall: async () => ({ ok: true }),
    }),
  })

  // Hub session receives 0 project tools
  const hubOpen = mgr.openOrCreate({ agentId: 'codex', scope: 'hub', cwd: dir })
  assert.equal(hubOpen.ok, true)
  const sessId = hubOpen.session.id

  const sseEvents = []
  const unsub = mgr.subscribe((ev) => sseEvents.push(ev))

  // Turn 1 with approval
  const t1 = mgr.sendMessage(sessId, { text: 'NEED_APPROVAL please' })
  assert.equal(t1.ok, true)
  await new Promise((r) => setTimeout(r, 40))
  const mid = mgr.get(sessId).session
  assert.equal(mid.status, 'waiting_approval')
  assert.equal(mid.pendingRequests.length, 1)

  let t2
  const continueOnComplete = mgr.subscribe((event) => {
    if (event.type === 'turn.completed' && event.sessionId === sessId && event.turnId === t1.turnId) {
      t2 = mgr.sendMessage(sessId, { text: 'second turn' })
    }
  })
  const resp = await mgr.respond(sessId, { requestId: 'req-1', decision: 'accept' })
  assert.equal(resp.ok, true)
  await new Promise((r) => setTimeout(r, 40))
  continueOnComplete()
  assert.equal(t2?.ok, true, t2?.detail)
  const after2 = mgr.get(sessId).session
  assert.equal(after2.status, 'idle')
  assert.equal(after2.nativeSessionId, 'thr-live-001')
  assert.equal(after2.nativeSessionHasTurn, true)
  assert.equal(calls.length, 1, 'warm multi-turn must reuse live process via afterTurn')
  assert.equal(calls[0].toolCount, 0, 'hub session must NOT receive project tools')
  assert.ok(after2.messages.some((m) => m.role === 'assistant' && m.text === 'approved:accept'))
  assert.ok(after2.messages.some((m) => m.role === 'assistant' && m.text === 'echo:second turn'))

  // Project session receives role-scoped tools
  const projOpen = mgr.openOrCreate({ agentId: 'codex', scope: 'project', projectId: 'proj-1', roleKind: 'commander', cwd: dir })
  mgr.sendMessage(projOpen.session.id, { text: 'plan project' })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls[1].toolCount, 1, 'project session must receive bound Concerto tools')

  unsub()
  const closed = await mgr.closeAll()
  assert.equal(closed.ok, true)
  assert.equal(closed.alivePids.length, 0)
  // After shutdown begins, new messages are rejected
  assert.equal(mgr.sendMessage(sessId, { text: 'after close' }).code, 'closing')

  // Cold restart loads persisted history and resumes nativeSessionId
  const mgr2 = createDesktopSessionManager({ stateDir: dir, connectorRegistry: registry, catalog: buildAgentCatalog(), defaultCwd: dir })
  const reloaded = mgr2.get(sessId).session
  assert.equal(reloaded.resumeState, 'ready')
  assert.equal(reloaded.nativeSessionId, 'thr-live-001')
  assert.equal(reloaded.messages.length, 4)

  mgr2.sendMessage(sessId, { text: 'after restart' })
  await new Promise((r) => setTimeout(r, 40))
  const resumedCall = calls.at(-1)
  assert.equal(resumedCall.resumeSessionId, 'thr-live-001')
  assert.equal(mgr2.get(sessId).session.resumeState, 'resumed')
  await mgr2.closeAll()
})

test('IME composition guard, draft/scroll store, focus policy, and strict SSE session attribution', () => {
  // 1. Microsoft Pinyin IME guard
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', isComposing: true, nowMs: 100 }), false, 'isComposing must block Enter')
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', keyCode: 229, nowMs: 100 }), false, 'keyCode 229 must block Enter')
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', composingRef: true, nowMs: 100 }), false, 'composingRef must block Enter')
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', lastCompositionEndMs: 100, nowMs: 130 }), false, 'post-compositionend grace window must block stray Enter')
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', shiftKey: true, nowMs: 200 }), false, 'Shift+Enter inserts newline')
  assert.equal(shouldSubmitOnKeyDown({ key: 'Enter', lastCompositionEndMs: 100, nowMs: 200 }), true, 'plain Enter after composition submits')

  // 2. Draft & scroll preservation across A -> B -> A
  const fakeStorage = {
    data: {},
    getItem(k) { return this.data[k] ?? null },
    setItem(k, v) { this.data[k] = v },
  }
  const uiStore = createSessionUiStateStore({ storage: fakeStorage })
  uiStore.patch('hub:codex', { draft: '草稿A', scrollTop: 240, pinnedToBottom: false, selectionStart: 3, selectionEnd: 3 })
  uiStore.patch('hub:opencode', { draft: '草稿B', scrollTop: 90, pinnedToBottom: false })
  assert.equal(uiStore.get('hub:codex').draft, '草稿A')
  assert.equal(uiStore.get('hub:codex').scrollTop, 240)
  assert.equal(uiStore.get('hub:opencode').draft, '草稿B')

  // Draft survives storage reload
  const reloadedStore = createSessionUiStateStore({ storage: fakeStorage })
  assert.equal(reloadedStore.get('hub:codex').draft, '草稿A')

  // 3. Focus restoration respects dialogs, config drawer, and approval cards
  const composer = { tagName: 'TEXTAREA', disabled: false }
  assert.equal(shouldRestoreComposerFocus({ activeElement: { tagName: 'BODY' }, composerEl: composer }), true)
  assert.equal(shouldRestoreComposerFocus({ activeElement: { tagName: 'BODY' }, composerEl: composer, drawerOpen: true }), false)
  assert.equal(shouldRestoreComposerFocus({ activeElement: { tagName: 'BODY' }, composerEl: composer, modalOpen: true }), false)
  const approvalBtn = { tagName: 'BUTTON', closest: (sel) => (sel.includes('.cc-session-request') ? {} : null) }
  assert.equal(shouldRestoreComposerFocus({ activeElement: approvalBtn, composerEl: composer }), false)

  // 4. Strict session event attribution (session B event never leaks into session A)
  const sessA = { id: 'sess-A', status: 'running', messages: [{ id: 'm1', role: 'assistant', text: 'A:', status: 'streaming', toolEvents: [] }], pendingRequests: [] }
  const unchanged = applySessionEvent(sessA, { type: 'message.delta', sessionId: 'sess-B', messageId: 'm1', delta: 'WRONG' })
  assert.equal(unchanged.messages[0].text, 'A:')
  const updated = applySessionEvent(sessA, { type: 'message.delta', sessionId: 'sess-A', messageId: 'm1', delta: 'OK' })
  assert.equal(updated.messages[0].text, 'A:OK')

  // 5. Honest resume status descriptions
  assert.equal(describeResumeStatus({ resumeState: 'resumed', capabilities: { resume: true } }).label, '已恢复原会话')
  assert.equal(describeResumeStatus({ resumeState: 'failed', capabilities: { resume: true }, nativeSessionId: 't1' }).canRetryResume, true)
  assert.equal(describeResumeStatus({ resumeState: 'unsupported', capabilities: { resume: false } }).label, '不支持恢复')
})

test('catalog + desktop_canvas default ALL built-in agents to unified protocol session while keeping native mode opt-in', () => {
  const catalog = buildAgentCatalog()
  assert.equal(catalog.length, 11)
  for (const agent of catalog) {
    assert.equal(agent.unifiedSession, true, `${agent.id} 必须默认启用统一协议会话`)
    assert.equal(defaultSurfaceMode({ ...agent, connectorReady: false }), 'session', `${agent.id} 即使未绑定协议也默认进统一会话引导而非自动贴合外部窗口`)
    assert.equal(defaultSurfaceMode({ ...agent, connectorReady: true }), 'session')
  }
  assert.equal(defaultSurfaceMode({ id: 'legacy', unifiedSession: false }), 'native')
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: 'codex', surfaceMode: 'session' }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: 'codex', surfaceMode: 'native' }), 'agent')
})

test('desktop_server exposes authenticated /desktop/sessions HTTP routes and unifiedSessions capability', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-dsess-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {} },
  })
  t.after(async () => {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const boot = await (await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })).json()
  assert.equal(boot.desktop.unifiedSessions, true)
  const codexAgent = boot.agents.find((a) => a.id === 'codex')
  const ocAgent = boot.agents.find((a) => a.id === 'opencode')
  assert.equal(codexAgent.unifiedSession, true)
  assert.equal(codexAgent.connectorCapabilities.streaming, true)
  assert.equal(codexAgent.connectorCapabilities.resume, true)
  assert.equal(ocAgent.unifiedSession, true)
  assert.equal(ocAgent.connectorCapabilities.streaming, true)
  assert.equal(ocAgent.connectorCapabilities.resume, true)

  // Open sessions for Codex & OpenCode
  const openCodex = await (await fetch(`${srv.url}/concerto/desktop/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'codex', scope: 'hub', cwd: dir }),
  })).json()
  assert.equal(openCodex.ok, true)
  assert.equal(openCodex.session.agentId, 'codex')

  const openOc = await (await fetch(`${srv.url}/concerto/desktop/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'opencode', scope: 'hub', cwd: dir }),
  })).json()
  assert.equal(openOc.ok, true)
  assert.equal(openOc.session.agentId, 'opencode')

  const listed = await (await fetch(`${srv.url}/concerto/desktop/sessions?scope=hub`, { headers })).json()
  assert.equal(listed.ok, true)
  assert.equal(listed.sessions.length, 2)
})

test('mcp-bridge resolves app.asar.unpacked proxy path and system node (or ELECTRON_RUN_AS_NODE) in packaged Electron', () => {
  const unpacked = resolveMcpBridgeProxyPath(
    'C:\\App\\resources\\app.asar\\packages\\concerto-core\\connector',
    (p) => p.includes('app.asar.unpacked'),
  )
  assert.ok(unpacked.includes('app.asar.unpacked'), `expected unpacked path, got ${unpacked}`)

  const withNode = resolveMcpBridgeRuntime({
    execPath: 'C:\\App\\Concerto.exe',
    isElectron: true,
    platform: 'win32',
    pathEnv: 'C:\\Program Files\\nodejs',
    fileExists: (p) => p === join('C:\\Program Files\\nodejs', 'node.exe'),
  })
  assert.equal(withNode.command, join('C:\\Program Files\\nodejs', 'node.exe'))
  assert.deepEqual(withNode.extraEnv, {})

  const withoutNode = resolveMcpBridgeRuntime({
    execPath: 'C:\\App\\Concerto.exe',
    isElectron: true,
    platform: 'win32',
    pathEnv: '',
    fileExists: () => false,
  })
  assert.equal(withoutNode.command, 'C:\\App\\Concerto.exe')
  assert.equal(withoutNode.extraEnv.ELECTRON_RUN_AS_NODE, '1')
})

test('isSameFileStat accepts Windows Electron statSync.dev=0 while still rejecting swapped inode/device', () => {
  const mk = (dev, ino, size = 128, mtimeMs = 1000) => ({ isFile: () => true, dev, ino, size, mtimeMs })
  assert.equal(isSameFileStat(mk(0, 999, 128, 1000), mk(2555372662, 999, 128, 1000)), true)
  assert.equal(isSameFileStat(mk(0, 999, 128, 1000), mk(2555372662, 1000, 128, 1000)), false)
  assert.equal(isSameFileStat(mk(0, 999, 128, 1000), mk(2555372662, 999, 256, 1000)), false)
  assert.equal(isSameFileStat(mk(10, 999, 128, 1000), mk(20, 999, 128, 1000)), false)
  assert.equal(isSameFileStat(mk(10, 999, 128, 1000), mk(10, 999, 128, 1000)), true)
})

test('claude-adapter uses dontAsk + disallowedTools + allowedTools MCP allowlist for read-only reviewers', () => {
  const ro = buildClaudeCliArgs({
    sandbox: 'read-only',
    approvals: 'ask',
    mcpConfigPath: 'C:\\tmp\\mcp.json',
    dynamicTools: [{ name: 'get_task' }, { name: 'submit_review' }],
  })
  assert.equal(ro[ro.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.ok(ro.includes('--strict-mcp-config'))
  assert.ok(ro[ro.indexOf('--disallowedTools') + 1].includes('Write'))
  assert.ok(ro[ro.indexOf('--allowedTools') + 1].includes('mcp__concerto__submit_review'))

  const rw = buildClaudeCliArgs({
    sandbox: 'workspace-write',
    approvals: 'ask',
    mcpConfigPath: 'C:\\tmp\\mcp.json',
    dynamicTools: [{ name: 'submit_result' }],
  })
  assert.equal(rw[rw.indexOf('--permission-mode') + 1], 'acceptEdits')
  assert.equal(rw.includes('--disallowedTools'), false)
  assert.equal(rw[rw.indexOf('--allowedTools') + 1], 'mcp__concerto__submit_result')
})

test('codex native history helpers normalize thread summaries and turn items into unified messages', () => {
  const summary = normalizeCodexThreadSummary({
    id: 'thr_abc123',
    cwd: 'F:\\CodingFolder\\Concerto',
    name: '',
    preview: '帮我排查 Electron 焦点丢失问题\n并补单测',
    updatedAt: 1776000000,
    createdAt: 1775999000,
    model: 'gpt-5.4',
  })
  assert.equal(summary.nativeSessionId, 'thr_abc123')
  assert.equal(summary.cwd, 'F:\\CodingFolder\\Concerto')
  assert.equal(summary.title, '帮我排查 Electron 焦点丢失问题 并补单测')
  assert.ok(summary.updatedAt.startsWith('2026-'))

  const msgs = normalizeCodexTurnsToMessages([
    {
      id: 'turn-1',
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: '看看 main.mjs' }] },
        { type: 'commandExecution', id: 'cmd-1', command: 'git status', aggregatedOutput: 'clean', exitCode: 0, status: 'completed' },
        { type: 'fileChange', id: 'fc-1', changes: [{ path: 'electron/main.mjs' }] },
        { type: 'agentMessage', id: 'am-1', text: '已经定位到 SetParent 焦点问题。' },
      ],
    },
  ], summary.updatedAt)
  assert.equal(msgs.length, 2)
  assert.equal(msgs[0].role, 'user')
  assert.equal(msgs[0].text, '看看 main.mjs')
  assert.equal(msgs[1].role, 'assistant')
  assert.equal(msgs[1].text, '已经定位到 SetParent 焦点问题。')
  assert.equal(msgs[1].toolEvents.length, 2)
  assert.equal(msgs[1].toolEvents[0].kind, 'command')
  assert.equal(msgs[1].toolEvents[1].kind, 'file')
})

test('codex-adapter listThreads/readThread and acp-adapter listSessions/readSession hydrate real native history', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-native-hist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fakeCodex = join(dir, 'fake-codex-history.mjs')
  writeFileSync(fakeCodex, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') return send({ id: msg.id, result: { ok: true } })
  if (msg.method === 'thread/list') {
    return send({ id: msg.id, result: { data: [{ id: 'thr-99', cwd: 'F:\\\\Work\\\\Alpha', name: 'Alpha 修复', preview: '修复登录态', updatedAt: 1776000100, createdAt: 1776000000 }] } })
  }
  if (msg.method === 'thread/read') {
    return send({ id: msg.id, result: { thread: { id: 'thr-99', cwd: 'F:\\\\Work\\\\Alpha', name: 'Alpha 修复', updatedAt: 1776000100, turns: [{ id: 't1', items: [{ type: 'userMessage', content: [{ type: 'text', text: '你好 Codex' }] }, { type: 'agentMessage', id: 'a1', text: '已就绪' }] }] } } })
  }
})
`)
  const codex = createCodexAdapter({
    timeoutMs: 3000,
    spawnProcess: (_bin, _args, options) => spawn(process.execPath, [fakeCodex], options),
  })
  const listedCodex = await codex.listThreads({ limit: 10 })
  assert.equal(listedCodex.ok, true)
  assert.equal(listedCodex.sessions.length, 1)
  assert.equal(listedCodex.sessions[0].nativeSessionId, 'thr-99')
  const readCodex = await codex.readThread('thr-99')
  assert.equal(readCodex.ok, true)
  assert.equal(readCodex.messages.length, 2)
  assert.equal(readCodex.messages[1].text, '已就绪')

  const fakeAcp = join(dir, 'fake-acp-history.mjs')
  writeFileSync(fakeAcp, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } })
  }
  if (msg.method === 'session/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: 'ses_oc_7', cwd: 'F:\\\\Work\\\\Beta', title: 'Beta 重构', updatedAt: '2026-04-01T10:00:00.000Z' }] } })
  }
  if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_oc_7', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '重构 Beta 模块' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_oc_7', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成重构' } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`)
  const acp = createAcpAdapter({
    id: 'opencode',
    displayName: 'OpenCode',
    bin: process.execPath,
    binNames: [],
    args: [fakeAcp],
    timeoutMs: 3000,
    spawnProcess: (_bin, args, options) => spawn(process.execPath, args, options),
  })
  const listedAcp = await acp.listSessions()
  assert.equal(listedAcp.ok, true)
  assert.equal(listedAcp.sessions.length, 1)
  assert.equal(listedAcp.sessions[0].nativeSessionId, 'ses_oc_7')
  const readAcp = await acp.readSession('ses_oc_7', { cwd: dir })
  assert.equal(readAcp.ok, true)
  assert.equal(readAcp.messages.length, 2)
  assert.equal(readAcp.messages[0].role, 'user')
  assert.equal(readAcp.messages[1].text, '已完成重构')
})

test('session_manager imports native history with full messages and groupSessionsByProject deduplicates by cwd', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-import-native-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const registry = createConnectorRegistry()
  registry.register({
    id: 'codex',
    protocol: 'codex-app-server',
    capabilities: { streaming: true, resume: true, approval: true, cancel: true, dynamicTools: true },
    probe: async () => ({ ok: true }),
    start: () => ({ completion: Promise.resolve({ ok: true, status: 'completed' }), cancel: async () => ({ ok: true }) }),
    listThreads: async () => ({
      ok: true,
      supported: true,
      sessions: [
        { nativeSessionId: 'thr-1', cwd: 'F:\\CodingFolder\\Concerto', title: 'Concerto 主任务', preview: '排查焦点', updatedAt: '2026-04-02T12:00:00.000Z' },
        { nativeSessionId: 'thr-tmp', cwd: 'C:\\Users\\x\\AppData\\Local\\Temp\\concerto-smoke-1', title: '临时测试', preview: '', updatedAt: '2026-04-02T11:00:00.000Z' },
      ],
    }),
    readThread: async (id) => ({
      ok: true,
      supported: true,
      thread: { nativeSessionId: id, cwd: 'F:\\CodingFolder\\Concerto', title: 'Concerto 主任务' },
      messages: [
        { id: 'm1', role: 'user', text: '旧问题', status: 'completed', toolEvents: [], createdAt: '2026-04-02T11:59:00.000Z', updatedAt: '2026-04-02T11:59:00.000Z' },
        { id: 'm2', role: 'assistant', text: '旧回复', status: 'completed', toolEvents: [], createdAt: '2026-04-02T12:00:00.000Z', updatedAt: '2026-04-02T12:00:00.000Z' },
      ],
    }),
  })

  const mgr = createDesktopSessionManager({ stateDir: dir, connectorRegistry: registry, catalog: buildAgentCatalog(), defaultCwd: dir })
  const listed = await mgr.listNativeHistory({ agentId: 'codex', forceRefresh: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sessions.length, 2)

  const imported = await mgr.importNativeSession({ agentId: 'codex', nativeSessionId: 'thr-1', scope: 'hub' })
  assert.equal(imported.ok, true)
  assert.equal(imported.hydrated, true)
  assert.equal(imported.session.nativeSessionId, 'thr-1')
  assert.equal(imported.session.nativeSessionHasTurn, true)
  assert.equal(imported.session.resumeState, 'ready')
  assert.equal(imported.session.messages.length, 2)

  // Re-importing same nativeSessionId reuses the existing Concerto session without duplicating
  const importedAgain = await mgr.importNativeSession({ agentId: 'codex', nativeSessionId: 'thr-1', scope: 'hub' })
  assert.equal(importedAgain.session.id, imported.session.id)

  // groupSessionsByProject deduplicates thr-1 and hides temp dir when hideTempDirs=true
  assert.equal(isTempProjectPath('C:\\Users\\x\\AppData\\Local\\Temp\\concerto-smoke-1'), true)
  assert.equal(isTempProjectPath('F:\\CodingFolder\\Concerto'), false)
  const grouped = groupSessionsByProject({
    sessions: mgr.list({ agentId: 'codex', scope: 'hub' }),
    nativeSessions: listed.sessions,
    hideTempDirs: true,
  })
  assert.equal(grouped.length, 1)
  assert.equal(grouped[0].folderName, 'Concerto')
  assert.equal(grouped[0].items.length, 1)
  assert.equal(grouped[0].items[0].kind, 'concerto')
})

test('claude-desktop opts into unifiedSession, custom ACP connectors project into bootstrap/roster, and native docking defaults off SetParent', async (t) => {
  assert.equal(getCatalogAgent('claude-desktop').unifiedSession, true)
  assert.equal(getCatalogAgent('claude-desktop').nativeEmbedding, true)

  const mainSrc = readFileSync(resolve('electron/main.mjs'), 'utf8')
  assert.ok(mainSrc.includes('embedded: payload.embedded === true'), '原生贴合默认必须走顶层宿主联动 Z-order，避免跨进程 SetParent 抢丢 Chromium 键盘焦点')
  assert.ok(WIN32_HELPER_SCRIPT.includes('AttachThreadInput'), 'Win32 桥必须包含 AttachThreadInput 焦点恢复支持')

  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-custom-acp-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {} },
  })
  t.after(async () => {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const saved = await (await fetch(`${srv.url}/concerto/connectors/custom`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ displayName: 'My ACP Bot', mode: 'acp', command: `${process.execPath} --version` }),
  })).json()
  assert.equal(saved.ok, true)
  const customId = saved.connector.id

  const boot = await (await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })).json()
  const projected = boot.agents.find((a) => a.id === customId)
  assert.ok(projected, '自定义 ACP 连接器必须自动投影到桌面 Agent 列表')
  assert.equal(projected.unifiedSession, true)
  assert.equal(projected.customConnector, true)
  assert.equal(projected.connectorReady, true)
  assert.equal(projected.nativeEmbedding, false)

  // Can also open a unified session and seat the custom ACP connector into a project roster
  const opened = await (await fetch(`${srv.url}/concerto/desktop/sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ agentId: customId, scope: 'hub', cwd: dir }),
  })).json()
  assert.equal(opened.ok, true)
  assert.equal(opened.session.connectorId, customId)

  const createdProj = await (await fetch(`${srv.url}/concerto/desktop/projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Custom ACP Demo', cwd: dir, roster: { commander: 'codex', workers: [customId], reviewers: [] } }),
  })).json()
  assert.equal(createdProj.ok, true)

  const removed = await (await fetch(`${srv.url}/concerto/connectors/custom?id=${encodeURIComponent(customId)}`, {
    method: 'DELETE',
    headers,
  })).json()
  assert.equal(removed.ok, true)
})

test('api-adapter streams OpenAI-compatible SSE deltas and supports warm multi-turn afterTurn', async () => {
  const seenBodies = []
  const fakeFetch = async (_url, init) => {
    seenBodies.push(JSON.parse(init.body))
    const turnIdx = seenBodies.length
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: `第${turnIdx}轮:` } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '收到' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('')
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  const adapter = createApiAdapter({
    id: 'test-api',
    baseUrl: 'http://127.0.0.1:9999/v1',
    model: 'demo-model',
    apiKey: 'sk-test-only',
    fetchImpl: fakeFetch,
  })

  const deltas = []
  let turns = 0
  const out = await adapter.start({
    prompt: '你好',
    onEvent: (ev) => { if (ev.type === 'output.delta') deltas.push(ev.delta) },
    afterTurn: async () => {
      turns += 1
      if (turns === 1) return { prompt: '继续' }
      return null
    },
  }).completion

  assert.equal(out.ok, true)
  assert.equal(out.text, '第2轮:收到')
  assert.deepEqual(deltas, ['第1轮:', '收到', '第2轮:', '收到'])
  assert.equal(seenBodies.length, 2)
  assert.equal(seenBodies[1].messages.length, 3, '第二轮必须携带第一轮 user+assistant 上下文')
})

test('dsh-adapter parses headless NDJSON events, supports --session-id resume and buildDshHeadlessArgs', async (t) => {
  const args = buildDshHeadlessArgs({ resumeSessionId: 'session-42', sandbox: 'read-only', approvals: 'accept' })
  assert.deepEqual(args, ['--profile', 'headless', '--json', '--session-id', 'session-42', '--permission-mode', 'read-only', '--approval-policy', 'never', '-'])

  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-dsh-fake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeDsh = join(dir, 'fake-dsh.mjs')
  writeFileSync(fakeDsh, `
const sid = process.argv.includes('--session-id') ? process.argv[process.argv.indexOf('--session-id') + 1] : 'session-new-1'
let stdin = ''
process.stdin.on('data', (c) => { stdin += c.toString() })
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: sid }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'status', phase: 'turn_start', turn: 1 }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'delta', text: 'DSH:' + stdin.trim() }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'DSH:' + stdin.trim() }) + '\\n')
})
`)
  const adapter = createDshAdapter({
    bin: fakeDsh,
    spawnProcess: (_b, spawnArgs, options) => spawn(process.execPath, [fakeDsh, ...spawnArgs], options),
  })
  const events = []
  const res = await adapter.start({
    cwd: dir,
    prompt: 'hello',
    resumeSessionId: 'session-prev-9',
    onEvent: (ev) => events.push(ev),
  }).completion

  assert.equal(res.ok, true)
  assert.equal(res.text, 'DSH:hello')
  assert.ok(events.some((e) => e.type === 'session.resumed' && e.sessionId === 'session-prev-9'))
  assert.ok(events.some((e) => e.type === 'output.delta' && e.delta === 'DSH:hello'))
})

test('per-agent protocol binding binds OpenAI API onto Doubao with secret isolation and live unified session chat', async (t) => {
  const { createServer } = await import('node:http')
  const mockApi = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'doubao-test' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '豆包统一会话已通' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r))
  const apiPort = mockApi.address().port

  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-bind-proto-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {} },
  })
  t.after(async () => {
    await srv.close()
    await new Promise((r) => mockApi.close(r))
    rmSync(dir, { recursive: true, force: true })
  })

  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }

  // 1. Unbound Doubao still opens a unified session cleanly and probes honestly as unbound
  const openUnbound = await (await fetch(`${srv.url}/concerto/desktop/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'doubao', scope: 'hub', cwd: dir }),
  })).json()
  assert.equal(openUnbound.ok, true)

  const probeBefore = await (await fetch(`${srv.url}/concerto/desktop/sessions/probe?agentId=doubao&refresh=1`, { headers })).json()
  assert.equal(probeBefore.ok, false)
  assert.equal(probeBefore.bound, false)

  // 2. Bind OpenAI-compatible API directly to Doubao (literal secret must be redacted from bootstrap)
  const bound = await (await fetch(`${srv.url}/concerto/desktop/agents/doubao/protocol`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      mode: 'api',
      baseUrl: `http://127.0.0.1:${apiPort}/v1`,
      model: 'doubao-test',
      apiKey: 'sk-secret-do-not-leak',
    }),
  })).json()
  assert.equal(bound.ok, true)
  assert.equal(bound.probe.ok, true)
  assert.equal(bound.binding.apiKey, undefined)
  assert.equal(bound.binding.hasApiKey, true)

  const boot = await (await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })).json()
  const doubaoAgent = boot.agents.find((a) => a.id === 'doubao')
  assert.equal(doubaoAgent.connectorReady, true)
  assert.equal(doubaoAgent.protocolBinding.mode, 'api')
  assert.equal(JSON.stringify(boot).includes('sk-secret-do-not-leak'), false, '明文密钥绝不可出现在 bootstrap 响应中')

  // 3. Chat immediately in the ALREADY-OPEN Doubao unified session!
  const sent = await (await fetch(`${srv.url}/concerto/desktop/sessions/${encodeURIComponent(openUnbound.session.id)}/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: '测试豆包' }),
  })).json()
  assert.equal(sent.ok, true)

  let settled = null
  for (let i = 0; i < 40; i += 1) {
    const polled = await (await fetch(`${srv.url}/concerto/desktop/sessions/${encodeURIComponent(openUnbound.session.id)}`, { headers })).json()
    if (polled.session?.status === 'idle') { settled = polled.session; break }
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(settled)
  assert.equal(settled.messages.at(-1).text, '豆包统一会话已通')

  // 4. Clear binding reverts cleanly
  const cleared = await (await fetch(`${srv.url}/concerto/desktop/agents/doubao/protocol`, {
    method: 'DELETE', headers,
  })).json()
  assert.equal(cleared.ok, true)
  assert.equal(cleared.probe.bound, false)
})
