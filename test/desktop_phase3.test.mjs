import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { buildAgentCatalog } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { buildLiteTaskPrompt, parseLiteReply, toPublicationData } from '../packages/concerto-core/desktop/lite_reflow.mjs'
import {
  buildWakePrompt,
  createTriggerEngine,
  checkStaleSubmissions,
  WAKE_PROMPT_MAX_CHARS,
} from '../packages/concerto-core/desktop/trigger_engine.mjs'
import { createWin32Bridge } from '../packages/concerto-core/desktop/win32_bridge.mjs'
import { createWindowDocker } from '../packages/concerto-core/desktop/window_docker.mjs'

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

/** 桌面项目默认 requirePlanApproval：先发布蓝图 → 提交计划 → 用户批准，再创建任务。 */
function seedApprovedTask(srv, runId, payload) {
  const commander = { kind: 'member', role: 'commander', id: 'antigravity' }
  const published = srv.runtime.publishViewObject(runId, {
    id: 'plan',
    type: 'checklist',
    title: '项目计划',
    expectedVersion: 0,
    data: { items: [{ label: '完成调研并交卷', checked: false }] },
  }, commander)
  assert.equal(published.ok, true, JSON.stringify(published))
  const proposed = srv.runtime.submit({
    decisionId: `propose-${Date.now()}`,
    expectedPlanRevision: srv.runtime.getStatus(runId).planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan', planVersion: published.version },
  }, runId, commander)
  assert.equal(proposed.ok, true, JSON.stringify(proposed))
  const approval = proposed.result
  assert.equal(typeof approval?.proposalId, 'string', JSON.stringify(proposed))
  const approved = srv.runtime.approvePlan(runId, {
    proposalId: approval.proposalId,
    commandId: `approve-${Date.now()}`,
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(approved.ok, true, JSON.stringify(approved))
  const created = srv.runtime.submit({
    decisionId: `create-${Date.now()}`,
    expectedPlanRevision: srv.runtime.getStatus(runId).planRevision,
    action: 'create_task',
    payload,
  }, runId, commander)
  assert.equal(created.ok, true, JSON.stringify(created))
  return srv.runtime.getStatus(runId).tasks[0].taskId
}

function createFakeTransport({ idleMs = 5000, processName = 'cursor', clipboard = '用户原文' } = {}) {
  const calls = []
  const state = { idleMs, processName, clipboard, foreground: 777 }
  const window = (hwnd = 4321) => ({
    hwnd,
    pid: 900 + (hwnd % 10),
    processName: state.processName,
    title: '目标窗口',
    rect: { x: 10, y: 20, width: 900, height: 640 },
    minimized: false,
    visible: true,
  })
  return {
    calls,
    state,
    kind: 'fake',
    async request(method, params = {}) {
      calls.push({ method, params })
      switch (method) {
        case 'ping': return { ok: true, pid: 42, platform: 'win32' }
        case 'findWindow': return { ok: true, window: window() }
        case 'positionWindow':
          return { ok: true, window: { ...window(params.hwnd), rect: { x: params.x, y: params.y, width: params.width, height: params.height } } }
        case 'hideWindow': return { ok: true, mode: params.mode, hwnd: params.hwnd }
        case 'restoreWindow': return { ok: true, window: window(params.hwnd) }
        case 'windowIdentity': return { ok: true, window: window(params.hwnd) }
        case 'getUserIdleMs': return { ok: true, idleMs: state.idleMs }
        case 'clipboardGet': return { ok: true, text: state.clipboard }
        case 'getForegroundWindow': return { ok: true, hwnd: state.foreground }
        case 'clipboardSet': state.clipboard = params.text; return { ok: true }
        case 'focusWindow': return { ok: true, hwnd: params.hwnd }
        case 'sendKeys': return { ok: true, keys: params.keys }
        default: return { ok: false, code: 'unknown_method', detail: method }
      }
    },
    dispose() {},
  }
}

/* ------------------------------------------------------------------ */
/* win32_bridge：常驻协议、三道安全门                                   */
/* ------------------------------------------------------------------ */

test('win32_bridge degrades honestly on non-windows platforms', async () => {
  const bridge = createWin32Bridge({ platform: 'darwin' })
  assert.equal(bridge.supported, false)
  assert.equal(bridge.capabilities().backend, 'unsupported')
  assert.deepEqual(await bridge.findWindow({ processNames: ['Cursor.exe'] }), {
    ok: false, code: 'unsupported', detail: 'win32 bridge unavailable on this platform',
  })
  assert.equal((await bridge.pasteAndSubmit({ hwnd: 1, expectedProcessNames: ['cursor'], text: 'hi' })).code, 'unsupported')
})

test('a packaged app uses its Windows identity for initial and subsequent docking', async () => {
  const appUserModelId = 'OpenAI.Codex_2p2nqsd0c76g0!App'
  const calls = []
  const bridge = createWin32Bridge({
    platform: 'win32',
    transport: {
      async request(method, params) {
        if (method === 'findWindow') {
          calls.push(params)
          if (calls.length > 1) return { ok: false, code: 'window_not_found' }
          return { ok: true, window: { hwnd: 500, pid: 200, processName: 'chatgpt' } }
        }
        assert.equal(method, 'positionWindow')
        return { ok: true }
      },
    },
  })
  const docker = createWindowDocker({ bridge })
  const request = {
    agentId: 'codex', appUserModelId, pids: [100], processNames: ['codex.exe'],
    rect: { x: 0, y: 40, width: 800, height: 600 },
  }
  assert.equal((await docker.attachAgent(request)).ok, true)
  assert.equal((await docker.attachAgent(request)).code, 'window_not_found')
  assert.deepEqual(calls, [
    { appUserModelId, previousHwnd: null },
    { appUserModelId, previousHwnd: 500 },
  ])
})

test('win32_bridge pasteAndSubmit verifies identity, respects idle, and restores clipboard in order', async () => {
  const transport = createFakeTransport()
  const bridge = createWin32Bridge({
    platform: 'win32',
    transport,
    sleep: async () => {},
    now: () => 1000,
  })
  assert.equal(bridge.supported, true)
  assert.equal(bridge.capabilities().persistent, false)

  const out = await bridge.pasteAndSubmit({
    hwnd: 4321,
    expectedProcessNames: ['Cursor.exe'],
    text: '短唤醒词',
    idleThresholdMs: 800,
    maxWaitIdleMs: 1000,
  })
  assert.equal(out.ok, true)
  assert.equal(out.clipboardRestored, true)
  assert.equal(transport.state.clipboard, '用户原文')

  const order = transport.calls.map((entry) => entry.method)
  assert.ok(order.indexOf('windowIdentity') < order.indexOf('clipboardGet'))
  assert.ok(order.indexOf('clipboardGet') < order.indexOf('clipboardSet'))
  const setTexts = transport.calls.filter((entry) => entry.method === 'clipboardSet').map((entry) => entry.params.text)
  assert.deepEqual(setTexts, ['短唤醒词', '用户原文'])
  assert.deepEqual(
    transport.calls.filter((entry) => entry.method === 'sendKeys').map((entry) => entry.params.keys),
    ['ctrl+v', 'enter'],
  )
  const focusCalls = transport.calls.filter((entry) => entry.method === 'focusWindow').map((entry) => entry.params.hwnd)
  assert.deepEqual(focusCalls, [4321, 777])
})

test('win32_bridge refuses a mismatched window and never touches the clipboard', async () => {
  const transport = createFakeTransport({ processName: 'chrome' })
  const bridge = createWin32Bridge({ platform: 'win32', transport, sleep: async () => {}, now: () => 0 })
  const out = await bridge.pasteAndSubmit({ hwnd: 4321, expectedProcessNames: ['cursor'], text: 'hi' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'window_mismatch')
  assert.equal(transport.calls.some((entry) => entry.method === 'clipboardSet'), false)
})

test('win32_bridge defers when the user is actively typing', async () => {
  const transport = createFakeTransport({ idleMs: 120 })
  const bridge = createWin32Bridge({ platform: 'win32', transport, sleep: async () => {}, now: () => 0 })
  const out = await bridge.pasteAndSubmit({
    hwnd: 4321,
    expectedProcessNames: ['cursor'],
    text: 'hi',
    idleThresholdMs: 800,
    maxWaitIdleMs: 0,
  })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'user_active_deferred')
  assert.equal(transport.calls.some((entry) => entry.method === 'sendKeys'), false)
})

/* ------------------------------------------------------------------ */
/* window_docker：DPI 贴合、隐藏、同步、还原                            */
/* ------------------------------------------------------------------ */

function createDockerBridge() {
  const calls = []
  const bridge = {
    supported: true,
    capabilities: () => ({ supported: true, backend: 'win32-bridge' }),
    async findWindow({ processNames = [] }) {
      calls.push({ method: 'findWindow', params: { processNames } })
      const hwnd = processNames[0] === 'B' ? 502 : 501
      return {
        ok: true,
        window: {
          hwnd,
          pid: hwnd - 400,
          processName: processNames[0] ?? 'cursor',
          title: `窗口 ${processNames[0] ?? ''}`,
          rect: { x: 10, y: 20, width: 800, height: 600 },
          minimized: false,
        },
      }
    },
    async positionWindow(params) {
      calls.push({ method: 'positionWindow', params })
      return { ok: true, window: { rect: { x: params.x, y: params.y, width: params.width, height: params.height } } }
    },
    async hideWindow(params) {
      calls.push({ method: 'hideWindow', params })
      return { ok: true }
    },
    async restoreWindow(params) {
      calls.push({ method: 'restoreWindow', params })
      return { ok: true }
    },
  }
  return { bridge, calls }
}

test('window_docker converts CSS rect to physical pixels with scaleFactor and never uses SetParent', async () => {
  const { bridge, calls } = createDockerBridge()
  const docker = createWindowDocker({ bridge })
  assert.equal(docker.capabilities().supported, true)
  assert.equal(docker.capabilities().setParent, false)

  const out = await docker.attachAgent({
    agentId: 'cursor',
    pids: [101],
    processNames: ['A'],
    hostScreenRect: { x: 100, y: 50, width: 1200, height: 800 },
    rect: { x: 10, y: 20, width: 300, height: 200 },
    scaleFactor: 1.5,
  })
  assert.equal(out.ok, true)
  const position = calls.find((entry) => entry.method === 'positionWindow')
  assert.deepEqual(
    { x: position.params.x, y: position.params.y, width: position.params.width, height: position.params.height },
    { x: 165, y: 105, width: 450, height: 300 },
  )
  assert.notEqual(position.params.topMost, true, '绝不使用全系统 HWND_TOPMOST；改由宿主联动 Z-order')
  assert.equal(position.params.restore, true)
})

test('window_docker hides inactive agents, follows host bounds with throttling, and restores originals', async () => {
  const { bridge, calls } = createDockerBridge()
  let clock = 1000
  const docker = createWindowDocker({ bridge, throttleMs: 20, now: () => clock })

  await docker.attachAgent({
    agentId: 'a', processNames: ['A'], hostScreenRect: { x: 100, y: 50 }, rect: { x: 10, y: 20, width: 300, height: 200 }, scaleFactor: 1,
  })
  await docker.attachAgent({
    agentId: 'b', processNames: ['B'], hostScreenRect: { x: 100, y: 50 }, rect: { x: 340, y: 20, width: 300, height: 200 }, scaleFactor: 1,
  })
  calls.length = 0

  const hidden = await docker.hideAllExcept('a')
  assert.equal(hidden.ok, true)
  assert.equal(hidden.hidden, 1)
  assert.deepEqual(calls.filter((entry) => entry.method === 'hideWindow').map((entry) => entry.params.hwnd), [502])

  clock = 1100
  const first = await docker.syncHostBounds({ hostBounds: { x: 200, y: 100, width: 1000, height: 700 }, scaleFactor: 2 })
  assert.equal(first.scheduled, false)
  assert.equal(first.updated, 1)
  const firstPosition = calls.filter((entry) => entry.method === 'positionWindow').at(-1)
  assert.deepEqual(
    { x: firstPosition.params.x, y: firstPosition.params.y, width: firstPosition.params.width, height: firstPosition.params.height },
    { x: 420, y: 240, width: 600, height: 400 },
  )

  clock = 1105
  const throttled = await docker.syncHostBounds({ hostBounds: { x: 300, y: 100, width: 1000, height: 700 }, scaleFactor: 2 })
  assert.equal(throttled.scheduled, true)
  assert.equal(throttled.updated, 0)

  clock = 2000
  await delay(40)
  const trailing = calls.filter((entry) => entry.method === 'positionWindow').at(-1)
  assert.equal(trailing.params.x, 620)

  const restored = await docker.restoreAll()
  assert.equal(restored.restored, 2)
  const restoreCalls = calls.filter((entry) => entry.method === 'restoreWindow')
  assert.equal(restoreCalls.length, 2)
  assert.deepEqual(restoreCalls[0].params.rect, { x: 10, y: 20, width: 800, height: 600 })
  assert.deepEqual(docker.attachedAgentIds(), [])
})

test('window_docker reports unsupported without a win32 bridge', async () => {
  const docker = createWindowDocker({ bridge: null })
  assert.equal(docker.capabilities().supported, false)
  const out = await docker.attachAgent({ agentId: 'x', processNames: ['X'], rect: { x: 0, y: 0, width: 10, height: 10 } })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'unsupported')
})

test('native app attachment uses child coordinates and releases the window before requesting close', async () => {
  const calls = []
  const bridge = {
    supported: true,
    async findWindow() { return { ok: true, window: { hwnd: 73, pid: 26, processName: 'chatgpt' } } },
    async embedWindow(options) { calls.push(['embed', options]); return { ok: true } },
    async restoreWindow(options) { calls.push(['restore', options]); return { ok: true } },
    async closeWindow(options) { calls.push(['close', options]); return { ok: true } },
  }
  const docker = createWindowDocker({ bridge, throttleMs: 0 })
  const appUserModelId = 'OpenAI.Codex_2p2nqsd0c76g0!App'
  const attached = await docker.attachAgent({
    agentId: 'codex', appUserModelId, embedded: true, hostHwnd: 45, hostPid: 16, scaleFactor: 1.5,
    rect: { x: 100, y: 80, width: 600, height: 400 },
    hostScreenRect: { x: 700, y: 20, width: 960, height: 640 },
  })
  assert.equal(attached.embedded, true)
  assert.deepEqual(calls[0], ['embed', {
    hwnd: 73, pid: 26, appUserModelId, hostHwnd: 45, hostPid: 16,
    x: 150, y: 120, width: 900, height: 600,
  }])
  await docker.syncHostBounds({ hostBounds: { x: 30, y: 500, width: 960, height: 640 }, scaleFactor: 1 })
  assert.equal(calls[1][1].x, 100)
  assert.equal(calls[1][1].y, 80)
  bridge.restoreWindow = async () => ({ ok: false, code: 'detach_failed' })
  assert.deepEqual(await docker.closeManagedWindows(), { blocked: true, agentId: 'codex' })
  assert.equal(calls.length, 2)
  bridge.restoreWindow = async (options) => { calls.push(['restore', options]); return { ok: true } }
  assert.deepEqual(await docker.closeManagedWindows(), { requested: 1, failed: 0 })
  assert.deepEqual(calls.slice(2).map(([method]) => method), ['restore', 'close'])
})

test('window_docker drops an outstanding lookup when selection changes', async () => {
  const lookup = Promise.withResolvers()
  const { bridge, calls } = createDockerBridge()
  bridge.findWindow = () => lookup.promise
  const docker = createWindowDocker({ bridge })
  await docker.hideAllExcept('codex')
  const pending = docker.attachAgent({ agentId: 'codex', rect: { x: 0, y: 0, width: 400, height: 300 } })
  await docker.hideAllExcept('dsh')
  lookup.resolve({ ok: true, window: { hwnd: 501, pid: 10 } })
  assert.equal((await pending).code, 'inactive_canvas')
  assert.deepEqual(calls, [])
})

test('window_docker hides an old window if native placement was already in flight', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { bridge } = createDockerBridge()
  bridge.positionWindow = async () => {
    started.resolve()
    return release.promise
  }
  const docker = createWindowDocker({ bridge })
  await docker.hideAllExcept('a')
  const pending = docker.attachAgent({ agentId: 'a', processNames: ['A'], rect: { x: 0, y: 0, width: 400, height: 300 } })
  await started.promise
  const switched = docker.hideAllExcept('b')
  release.resolve({ ok: true })
  assert.equal((await pending).code, 'inactive_canvas')
  await switched
  assert.equal(docker.attachedOf('a').hidden, true)
})

test('window_docker minimizes and restores only the currently selected canvas', async () => {
  const { bridge, calls } = createDockerBridge()
  const docker = createWindowDocker({ bridge })
  const rect = { x: 0, y: 0, width: 400, height: 300 }
  await docker.attachAgent({ agentId: 'a', processNames: ['A'], rect })
  await docker.attachAgent({ agentId: 'b', processNames: ['B'], rect })
  await docker.hideAllExcept('a')
  await docker.setHostSuspended(true)
  calls.length = 0
  await docker.setHostSuspended(false)
  assert.equal(docker.attachedOf('a').hidden, false)
  assert.equal(docker.attachedOf('b').hidden, true)
  assert.deepEqual(calls.map(({ method, params }) => [method, params.hwnd]), [['positionWindow', 501]])

  await docker.hideAllExcept(null)
  await docker.setHostSuspended(true)
  await docker.setHostSuspended(false)
  assert.equal(docker.attachedOf('a').hidden, true, 'an open overlay keeps docked windows hidden')
})

test('window_docker requests graceful close for hidden, visible and just-launched managed windows', async () => {
  const { bridge, calls } = createDockerBridge()
  const findWindow = bridge.findWindow
  bridge.findWindow = async (target) => target.pids?.[0] === 20
    ? { ok: true, window: { hwnd: 503, pid: 20, processName: 'launched' } }
    : findWindow(target)
  bridge.closeWindow = async (params) => {
    calls.push({ method: 'closeWindow', params })
    return { ok: true }
  }
  const docker = createWindowDocker({ bridge })
  const rect = { x: 0, y: 0, width: 400, height: 300 }
  await docker.attachAgent({ agentId: 'a', processNames: ['A'], rect })
  await docker.attachAgent({ agentId: 'b', processNames: ['B'], rect })
  await docker.hideAllExcept('a')
  const current = docker.attachedOf('a')
  const result = await docker.closeManagedWindows([
    { pid: current.pid, isRunning: () => true, launchedAt: Date.now() },
    { pid: 20, executablePath: 'C:\\Apps\\launched.exe', isRunning: () => true, launchedAt: Date.now() },
  ])
  assert.deepEqual(result, { requested: 3, failed: 0 })
  assert.deepEqual(calls.filter(({ method }) => method === 'closeWindow').map(({ params }) => params.hwnd), [501, 502, 503])
  assert.deepEqual(await docker.restoreAll(), { ok: true, restored: 0 })
  assert.equal((await docker.attachAgent({ agentId: 'a', rect })).code, 'inactive_canvas')
})

/* ------------------------------------------------------------------ */
/* trigger_engine：熔断、协议优先、CDP 无焦点、UIA 安全门               */
/* ------------------------------------------------------------------ */

test('window_docker confirms tray exit and still finds a window that starts after 12 seconds', async () => {
  const started = '134000000000000000'
  const launcherStart = Date.now() - 15_000
  let lookups = 0
  let quitAttempts = 0
  const docker = createWindowDocker({
    now: () => launcherStart + 16_000,
    bridge: {
      supported: true,
      async findWindow() {
        lookups += 1
        if (lookups === 1) return { ok: false, code: 'window_not_found' }
        return { ok: true, window: { hwnd: 73, pid: 26 } }
      },
      async closeWindow() { return { ok: true, process: { pid: 26, started } } },
      async quitProcess(identity) {
        assert.deepEqual(identity, { pid: 26, started })
        quitAttempts += 1
        return { ok: quitAttempts > 1 }
      },
    },
  })
  const launch = { pid: 26, executablePath: 'C:\\Apps\\Desktop.exe', isRunning: () => true, launchedAt: launcherStart }
  assert.deepEqual(await docker.closeManagedWindows([launch]), { requested: 1, failed: 1 })
  docker.cancelClose()
  assert.deepEqual(await docker.closeManagedWindows([]), { requested: 0, failed: 0 })
  assert.equal(lookups, 2)
})

test('trigger_engine short wake prompts stay under the hard limit', () => {
  const prompts = [
    buildWakePrompt({ kind: 'pull_task', projectName: '甲项目', taskId: 'task-1' }),
    buildWakePrompt({ kind: 'steer', taskId: 'task-1' }),
    buildWakePrompt({ kind: 'nudge_submit', taskId: 'task-1' }),
  ]
  for (const prompt of prompts) {
    assert.ok(prompt.length > 0 && prompt.length <= WAKE_PROMPT_MAX_CHARS, prompt)
  }
  assert.match(prompts[0], /concerto_pull_task/)
  assert.match(prompts[1], /concerto_get_steers/)
  assert.match(prompts[2], /concerto_submit_result/)
})

test('trigger_engine melts down before any channel when automation is paused', async () => {
  let protocolCalls = 0
  const engine = createTriggerEngine({
    catalog: buildAgentCatalog(),
    automationPaused: true,
    protocol: () => { protocolCalls += 1; return { ok: true } },
  })
  const out = await engine.fire({ agentId: 'antigravity', kind: 'pull_task', projectName: 'P', taskId: 'task-1' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'automation_paused')
  assert.equal(protocolCalls, 0)
})

test('trigger_engine prefers the protocol channel and reports the channel used', async () => {
  let protocolCalls = 0
  const engine = createTriggerEngine({
    catalog: buildAgentCatalog(),
    protocol: ({ prompt }) => { protocolCalls += 1; assert.ok(prompt.length <= WAKE_PROMPT_MAX_CHARS); return { ok: true, delivered: true } },
  })
  const out = await engine.fire({ agentId: 'antigravity', kind: 'pull_task', projectName: 'P', taskId: 'task-9' })
  assert.equal(out.ok, true)
  assert.equal(out.channel, 'protocol')
  assert.equal(protocolCalls, 1)
  assert.equal(out.promptLength, out.prompt.length)
})

function encodeWsText(payload) {
  const body = Buffer.from(payload, 'utf8')
  if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(body.length, 2)
  return Buffer.concat([header, body])
}

async function startCdpMock() {
  const messages = []
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      const port = server.address().port
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([{ id: 'page-1', type: 'page', title: 'Mock Chat', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]))
      return
    }
    res.statusCode = 404
    res.end()
  })
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (buffer.length < 2) return
        const opcode = buffer[0] & 0x0f
        let length = buffer[1] & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffer.length < 4) return
          length = buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffer.length < 10) return
          length = Number(buffer.readBigUInt64BE(2))
          offset = 10
        }
        const masked = (buffer[1] & 0x80) === 0x80
        const maskOffset = offset
        if (masked) offset += 4
        if (buffer.length < offset + length) return
        const payload = Buffer.from(buffer.subarray(offset, offset + length))
        if (masked) {
          const mask = buffer.subarray(maskOffset, maskOffset + 4)
          for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
        }
        buffer = buffer.subarray(offset + length)
        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode !== 0x1) continue
        const message = JSON.parse(payload.toString('utf8'))
        messages.push(message)
        socket.write(encodeWsText(JSON.stringify({
          id: message.id,
          result: { result: { type: 'object', value: { ok: true, length: 21 } } },
        })))
      }
    })
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  return {
    port: server.address().port,
    messages,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  }
}

test('trigger_engine injects through a real local CDP WebSocket while never touching UIA', async () => {
  const mock = await startCdpMock()
  let uiaCalls = 0
  const engine = createTriggerEngine({
    catalog: buildAgentCatalog(),
    cdp: { ports: { cursor: mock.port } },
    bridge: {
      supported: true,
      async findWindow() { uiaCalls += 1; return { ok: false, code: 'window_not_found' } },
      async pasteAndSubmit() { uiaCalls += 1; return { ok: false } },
    },
  })
  try {
    const out = await engine.fire({ agentId: 'cursor', kind: 'pull_task', projectName: 'P', taskId: 'task-3' })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.channel, 'cdp')
    assert.equal(uiaCalls, 0)
    assert.equal(mock.messages.length, 1)
    assert.equal(mock.messages[0].method, 'Runtime.evaluate')
    assert.match(mock.messages[0].params.expression, /concerto_pull_task/)
    assert.ok(mock.messages[0].params.expression.includes(out.prompt))
  } finally {
    await mock.close()
  }
})

test('trigger_engine falls back to UIA and surfaces its safety-gate codes', async () => {
  const attempts = []
  const engine = createTriggerEngine({
    catalog: buildAgentCatalog(),
    bridge: {
      supported: true,
      async findWindow() { return { ok: true, window: { hwnd: 4321, processName: 'doubao' } } },
      async pasteAndSubmit(params) {
        attempts.push(params)
        return { ok: false, code: 'user_active_deferred', detail: 'user is typing' }
      },
    },
  })
  const out = await engine.fire({ agentId: 'doubao', kind: 'pull_task', projectName: 'P', taskId: 'task-5' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'user_active_deferred')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].expectedProcessNames.includes('Doubao.exe'), true)
  assert.ok(attempts[0].text.length <= WAKE_PROMPT_MAX_CHARS)
})

test('stale submission watchdog marks running tasks with no MCP heartbeat', () => {
  const snapshot = { tasks: [{ taskId: 't1', title: '报告', memberId: 'doubao', state: 'running' }] }
  const out = checkStaleSubmissions({
    projects: [{ projectId: 'p1', name: '项目一', runId: 'run-1' }],
    runtime: { getStatus: () => snapshot },
    mcpHub: { lastSeenOf: () => null },
    staleAfterMs: 60000,
    now: () => 1000,
  })
  assert.equal(out.warnings.length, 1)
  assert.equal(out.warnings[0].agentId, 'doubao')
  assert.equal(out.warnings[0].reason, 'no_mcp_report')
  assert.deepEqual(out.staleAgentIds, ['doubao'])
})

/* ------------------------------------------------------------------ */
/* lite_reflow：提示词与容错解析                                        */
/* ------------------------------------------------------------------ */

test('lite_reflow builds a contract prompt with the concerto-result fence and parses a checklist', () => {
  const prompt = buildLiteTaskPrompt({
    taskId: 'task-1',
    projectName: '甲项目',
    title: '调研三条结论',
    objective: '给出可核验结论',
    acceptance: ['至少三条', '注明来源'],
    constraints: ['中文'],
  })
  assert.match(prompt, /```concerto-result/)
  assert.match(prompt, /task-1/)
  assert.match(prompt, /至少三条/)

  const raw = [
    '已完成调研。',
    '```concerto-result',
    JSON.stringify({
      summary: '交付三条结论',
      checksPassed: true,
      viewObject: {
        type: 'checklist',
        title: '结论清单',
        data: { items: [{ label: '结论一', checked: true }, { label: '结论二' }] },
      },
    }),
    '```',
  ].join('\n')
  const parsed = parseLiteReply(raw)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.checksPassed, true)
  assert.equal(parsed.viewObject.type, 'checklist')
  assert.equal(parsed.viewObject.data.items.length, 2)
  assert.equal(parsed.viewObject.data.items[1].checked, false)

  const published = toPublicationData(parsed.viewObject)
  assert.deepEqual(published.items[0], { label: '结论一', checked: true })
})

test('lite_reflow converts mindmap to the publication root shape and falls back honestly', () => {
  const parsed = parseLiteReply(`说明\n\`\`\`concerto-result\n${JSON.stringify({
    summary: '知识树',
    checksPassed: true,
    viewObject: { type: 'mindmap', title: '结构', data: { title: '根', children: [{ title: '枝' }] } },
  })}\n\`\`\``)
  assert.equal(parsed.ok, true)
  const published = toPublicationData(parsed.viewObject)
  assert.equal(published.root.label, '根')
  assert.equal(published.root.children[0].label, '枝')

  const fallback = parseLiteReply('只是一段没有结构块的回答')
  assert.equal(fallback.ok, false)
  assert.equal(fallback.rawFallback, true)
  assert.equal(fallback.checksPassed, false)

  const broken = parseLiteReply('```concerto-result\n{ nope\n```')
  assert.equal(broken.ok, false)
  assert.equal(broken.code, 'invalid_json')
  assert.equal(broken.rawFallback, true)

  const missingSummary = parseLiteReply('```concerto-result\n{"checksPassed": true}\n```')
  assert.equal(missingSummary.ok, false)
  assert.equal(missingSummary.code, 'invalid_block')
  assert.equal(missingSummary.rawFallback, true)
  assert.equal(missingSummary.checksPassed, false)
})

test('window_docker re-attaches a hidden window by previous hwnd and updates live cssRect', async () => {
  const calls = []
  let visible = true
  const bridge = {
    supported: true,
    capabilities: () => ({ supported: true, backend: 'win32-bridge' }),
    async findWindow() {
      calls.push('findWindow')
      if (!visible) return { ok: false, code: 'window_not_found' }
      return { ok: true, window: { hwnd: 601, pid: 101, processName: 'cursor', title: 'Cursor', rect: { x: 1, y: 2, width: 800, height: 600 }, minimized: false } }
    },
    async positionWindow(params) {
      calls.push({ method: 'positionWindow', params })
      visible = true
      return { ok: true, window: { rect: { x: params.x, y: params.y, width: params.width, height: params.height } } }
    },
    async hideWindow() { visible = false; return { ok: true } },
    async restoreWindow() { visible = true; return { ok: true } },
  }
  const docker = createWindowDocker({ bridge, throttleMs: 0 })
  const first = await docker.attachAgent({
    agentId: 'cursor', processNames: ['Cursor.exe'], hostScreenRect: { x: 0, y: 0, width: 1200, height: 800 }, rect: { x: 10, y: 20, width: 300, height: 200 }, scaleFactor: 1,
  })
  assert.equal(first.ok, true)
  await docker.hideAllExcept(null)
  assert.equal(visible, false)

  // Selection and attachment can arrive together. A hidden window still reuses its previous hwnd.
  const selected = docker.hideAllExcept('cursor')
  const redocked = await docker.attachAgent({
    agentId: 'cursor', processNames: ['Cursor.exe'], hostScreenRect: { x: 0, y: 0, width: 1200, height: 800 }, rect: { x: 20, y: 30, width: 400, height: 260 }, scaleFactor: 1,
  })
  await selected
  assert.equal(redocked.ok, true)
  assert.equal(visible, true)

  const updated = docker.updateCssRect('cursor', { x: 50, y: 60, width: 500, height: 320 })
  assert.equal(updated.ok, true)
  await docker.syncHostBounds({ hostBounds: { x: 10, y: 10, width: 1200, height: 800 }, scaleFactor: 1 })
  const lastPos = calls.filter((entry) => typeof entry === 'object' && entry.method === 'positionWindow').at(-1)
  assert.deepEqual(
    { x: lastPos.params.x, y: lastPos.params.y, width: lastPos.params.width, height: lastPos.params.height },
    { x: 60, y: 70, width: 500, height: 320 },
  )
})

/* ------------------------------------------------------------------ */
/* desktop_server：路由鉴权、暂停熔断、轻回流写入 Runtime              */
/* ------------------------------------------------------------------ */

test('desktop phase-3 routes enforce auth, automation pause, and write lite results into the runtime', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-phase3-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {} },
  })
  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const post = (path, body, extra = {}) => fetch(`${srv.url}/concerto${path}`, {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  })
  try {
    const unauth = await fetch(`${srv.url}/concerto/desktop/trigger`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'doubao' }),
    })
    assert.equal(unauth.status, 401)

    const created = await post('/desktop/projects', {
      name: '轻量项目',
      cwd: dir,
      roster: { commander: 'antigravity', workers: ['doubao'], reviewers: [] },
    }).then((res) => res.json())
    assert.equal(created.ok, true, JSON.stringify(created))
    const runId = created.project.runId
    const sessionId = created.project.sessionId

    const decision = seedApprovedTask(srv, runId, {
      title: '三条结论调研',
      objective: '给出可核验的三条结论',
      acceptance: ['至少三条', '注明来源'],
      constraints: ['中文'],
      dependsOn: [],
      assigneeRole: 'worker',
    })
    assert.equal(typeof decision, 'string')
    const taskId = decision

    const promptRes = await post('/desktop/lite/prompt', { projectId: created.project.projectId, agentId: 'doubao', taskId })
    assert.equal(promptRes.status, 200)
    const promptBody = await promptRes.json()
    assert.equal(promptBody.ok, true)
    assert.match(promptBody.prompt, /concerto-result/)
    assert.match(promptBody.prompt, /三条结论调研/)

    const reply = [
      '已产出三条结论。',
      '```concerto-result',
      JSON.stringify({
        summary: '三条结论已交付',
        checksPassed: true,
        viewObject: {
          type: 'checklist',
          title: '结论清单',
          data: { items: [{ label: '结论一', checked: true }, { label: '结论二', checked: true }] },
        },
      }),
      '```',
    ].join('\n')
    const submitRes = await post('/desktop/lite/submit', { projectId: created.project.projectId, agentId: 'doubao', taskId, text: reply })
    const submitted = await submitRes.json()
    assert.equal(submitRes.status, 200, JSON.stringify(submitted))
    assert.equal(submitted.ok, true, JSON.stringify(submitted))
    assert.equal(submitted.taskState, 'completed')
    assert.equal(submitted.viewObject.type, 'checklist')
    assert.equal(submitted.viewObject.version, 1)
    assert.equal(submitted.resultId.startsWith('result-'), true)

    // 轻回流门禁：有 MCP / 协议通道的端不许走轻回流交卷。
    const gateRes = await post('/desktop/lite/submit', { projectId: created.project.projectId, agentId: 'antigravity', taskId, text: reply })
    const gate = await gateRes.json()
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'invalid')
    assert.match(gate.detail, /不是轻回流端/)

    const sessionRes = await fetch(`${srv.url}/concerto/session?sessionId=${encodeURIComponent(sessionId)}`, { headers })
    assert.equal(sessionRes.status, 200)
    const session = await sessionRes.json()
    const task = session.snapshot.tasks.find((item) => item.taskId === taskId)
    assert.equal(task.state, 'completed')
    assert.deepEqual(task.result.artifactRefs, [submitted.viewObject.ref])
    const view = session.snapshot.viewObjects.find((item) => item.id === submitted.viewObject.id)
    assert.equal(view.type, 'checklist')
    assert.equal(view.data.items.length, 2)

    // 暂停熔断：路由层直接 412，且不会尝试任何桌面通道
    const paused = await post('/desktop/automation-pause', { paused: true }).then((res) => res.json())
    assert.equal(paused.ok, true)
    const triggerRes = await post('/desktop/trigger', { agentId: 'doubao', projectId: created.project.projectId })
    assert.equal(triggerRes.status, 412)
    const triggerBody = await triggerRes.json()
    assert.equal(triggerBody.code, 'automation_paused')
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bootstrap exposes staleWarning for a running task without MCP heartbeat', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-phase3-stale-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json'), policyRequiresReview: false },
    rendererDir: resolve('dist/renderer'),
    staleSubmissionMs: 60000,
    logger: { info() {}, warn() {}, error() {} },
  })
  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  try {
    const created = srv.createProject({
      name: '滞留项目',
      cwd: dir,
      roster: { commander: 'antigravity', workers: ['doubao'], reviewers: [] },
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    const runId = created.project.runId
    const taskId = seedApprovedTask(srv, runId, {
      title: '滞留任务',
      objective: '模拟未交卷',
      acceptance: ['有明确交付物'],
      constraints: [],
      dependsOn: [],
      assigneeRole: 'worker',
    })
    const started = srv.runtime.startExecution(runId, taskId, { memberId: 'doubao', connectorId: 'lite:doubao' })
    assert.equal(started.ok, true, JSON.stringify(started))

    const bootRes = await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })
    const boot = await bootRes.json()
    const doubao = boot.agents.find((agent) => agent.id === 'doubao')
    assert.equal(doubao.staleWarning.agentId, 'doubao')
    assert.equal(boot.staleSubmissions.warnings.length >= 1, true)
    assert.equal(boot.desktop.phase, 5)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop_server resolves omitted taskId for lite prompt/submit and restores docked windows before bridge dispose', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-phase3-close-'))
  const events = []
  const transport = createFakeTransport()
  const origRequest = transport.request.bind(transport)
  transport.request = async (method, params) => {
    events.push(`req:${method}`)
    return origRequest(method, params)
  }
  transport.dispose = () => { events.push('bridge:dispose') }

  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    rendererDir: resolve('dist/renderer'),
    win32Platform: 'win32',
    win32Transport: transport,
    logger: { info() {}, warn() {}, error() {} },
  })
  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const post = (path, body) => fetch(`${srv.url}/concerto${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  })
  try {
    const created = await post('/desktop/projects', {
      name: '自动定位任务项目',
      cwd: dir,
      roster: { commander: 'antigravity', workers: ['doubao'], reviewers: [] },
    }).then((res) => res.json())
    assert.equal(created.ok, true)
    seedApprovedTask(srv, created.project.runId, {
      title: '无显式 taskId 轻回流',
      objective: '验证未指定 taskId 时自动命中待办任务',
      acceptance: ['返回完整提示词'],
      constraints: [],
      dependsOn: [],
      assigneeRole: 'worker',
    })

    const promptBody = await post('/desktop/lite/prompt', {
      projectId: created.project.projectId,
      agentId: 'doubao',
    }).then((res) => res.json())
    assert.equal(promptBody.ok, true, JSON.stringify(promptBody))
    assert.match(promptBody.prompt, /无显式 taskId 轻回流/)

    const dockOut = await post('/desktop/dock', {
      agentId: 'doubao',
      action: 'dock',
      rect: { x: 10, y: 20, width: 300, height: 240 },
    }).then((res) => res.json())
    assert.equal(dockOut.ok, true, JSON.stringify(dockOut))

    await srv.close()
    const restoreIdx = events.indexOf('req:restoreWindow')
    const disposeIdx = events.indexOf('bridge:dispose')
    assert.ok(restoreIdx >= 0, `expected restoreWindow before dispose, got ${JSON.stringify(events)}`)
    assert.ok(disposeIdx > restoreIdx, `expected restoreWindow (${restoreIdx}) before bridge:dispose (${disposeIdx})`)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
