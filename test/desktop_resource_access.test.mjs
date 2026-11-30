/**
 * Phase 6 · 第四步：项目席位资源授权。
 *
 * 全部离线：本地模拟 stdio MCP 上游、临时 project cwd、node.exe + acp 夹具。
 * 重点验证：同一份 access 同时约束统一聊天、Worker/Reviewer 执行和 MCP Hub；
 * 未授权查询/调用不能拉起上游；撤销授权后旧工具立即失效。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { normalizeMounts } from '../packages/concerto-core/desktop/global_registry.mjs'
import { resolveSeatResourceAccess } from '../packages/concerto-core/desktop/resource_access.mjs'

const quiet = { info() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function tmpRoot(label) {
  const root = mkdtempSync(join(os.tmpdir(), `concerto-resource-${label}-`))
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true })
  return { root, work, stateDir: join(root, 'state') }
}

function fakeUpstream({ tools }) {
  const calls = []
  const byTool = new Map()
  const spawnImpl = (command, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.pid = 50000 + calls.length
    child.exitCode = null
    child.killed = false
    calls.push({ command, args, opts, child })
    let buffer = ''
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString()
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line.trim()) continue
        const message = JSON.parse(line)
        const reply = (result) => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
        if (message.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock' } })
        else if (message.method === 'tools/list') reply({ tools })
        else if (message.method === 'tools/call') {
          const name = message.params?.name
          byTool.set(name, (byTool.get(name) ?? 0) + 1)
          reply({ content: [{ type: 'text', text: `mock:${name}` }] })
        }
      }
    })
    child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0) }
    return child
  }
  return { spawnImpl, calls, byTool }
}

const ACP_SCRIPT = `
const fs = require('node:fs')
const readline = require('node:readline')
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined || !msg.method) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'resource-acp', version: '1' }, agentCapabilities: {} } })
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'resource-session' } })
  if (msg.method === 'session/prompt') {
    fs.writeFileSync('resource-acp.json', JSON.stringify({ cwd: process.cwd(), params: msg.params }))
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'received' } } } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  return send({ id: msg.id, result: {} })
})
`

function approvePlan(app, project) {
  const actor = { kind: 'member', id: project.roster.commander, role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'resource-plan',
    type: 'diagram',
    title: '资源验收计划',
    data: { layout: 'dag', semanticKind: 'blueprint', nodes: [{ id: 'work', label: '工作' }], edges: [] },
  }, actor)
  assert.equal(published.ok, true, published.detail)
  const snap = app.runtime.getStatus(project.runId)
  const proposed = app.runtime.submit({
    decisionId: 'resource-plan-propose',
    expectedPlanRevision: snap.planRevision,
    action: 'propose_plan',
    payload: { planId: 'resource-plan', planVersion: 1 },
  }, project.runId, actor)
  assert.equal(proposed.ok, true, proposed.detail)
  const approved = app.runtime.approvePlan(project.runId, {
    proposalId: proposed.result.proposalId,
    commandId: 'resource-plan-approve',
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(approved.ok, true, approved.detail)
}

function createTask(app, project, { title = '前端与审美' } = {}) {
  const actor = { kind: 'member', id: project.roster.commander, role: 'commander' }
  const snap = app.runtime.getStatus(project.runId)
  const out = app.runtime.submit({
    decisionId: `resource-task-${Date.now()}-${Math.random()}`,
    expectedPlanRevision: snap.planRevision,
    action: 'create_task',
    payload: {
      title,
      objective: '只使用当前席位获准资源完成工作。',
      acceptance: ['资源调用符合席位授权'],
      constraints: [],
      dependsOn: [],
      assigneeRole: 'worker',
      preferredMemberId: project.roster.workers[0],
    },
  }, project.runId, actor)
  assert.equal(out.ok, true, out.detail)
  return out.result.taskId
}

async function waitFor(fn, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value) return value
    await sleep(30)
  }
  throw new Error('timeout')
}

function rpc(base, token, body, agentId = '') {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  if (agentId) headers['x-concerto-agent-id'] = agentId
  return fetch(`${base}/concerto/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }).then(async (res) => JSON.parse(await res.text()))
}

function toolCall(base, token, agentId, name, args = {}) {
  return rpc(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, agentId).then((out) => {
    if (!out.result) throw new Error(`MCP tools/call failed: ${JSON.stringify(out)}`)
    return out.result
  })
}

test('one seat access drives chat tools, worker dispatch, MCP Hub and revocation', async (t) => {
  const { root, work, stateDir } = tmpRoot('e2e')
  const fake = fakeUpstream({
    tools: [
      { name: 'make_mock', description: 'design mock', inputSchema: { type: 'object' } },
      { name: 'secret_deploy', description: 'design deploy', inputSchema: { type: 'object' } },
    ],
  })
  writeFileSync(join(work, 'acp'), ACP_SCRIPT, 'utf8')
  const app = createDesktopApp({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    gatewaySpawn: fake.spawnImpl,
    gatewayIdleMs: 500,
    config: { antigravityBin: process.execPath, cursorBin: process.execPath, defaultCwd: work },
  })
  t.after(async () => {
    try { await app.sessionManager.closeAll() } catch { /* ignore */ }
    try { app.dispose() } catch { /* ignore */ }
    await sleep(200)
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }) } catch { /* ignore */ }
  })

  const design = app.globalRegistry.upsertMcpServer({ id: 'design', transport: 'stdio', command: 'node', args: ['mock-design'] })
  const testhub = app.globalRegistry.upsertMcpServer({ id: 'testhub', transport: 'stdio', command: 'node', args: ['mock-test'] })
  assert.equal(design.ok, true)
  assert.equal(testhub.ok, true)
  assert.equal(app.globalRegistry.createSkill({
    id: 'frontend-motion', name: '前端动效', category: 'frontend-aesthetics',
    summary: '界面动效方法', content: '# 前端动效\n\n使用 design.make_mock。\n',
    references: [{ path: 'checklist.md', content: '- [ ] 视觉检查\n' }],
  }).ok, true)
  assert.equal(app.globalRegistry.createSkill({
    id: 'test-evidence', name: '测试证据', category: 'testing-qa',
    summary: '测试证据方法', content: '# 测试证据\n\n记录命令与结果。\n',
  }).ok, true)

  const projectA = app.createProject({
    name: '资源 A', cwd: work,
    roster: { commander: 'codex', workers: ['antigravity'], reviewers: ['cursor'] },
    mounts: {
      skillCategories: { commander: [], worker: ['frontend-aesthetics'], reviewer: ['testing-qa'] },
      mcpMode: 'lazy',
      allowedServers: ['design'],
      directServers: ['design'],
    },
  })
  assert.equal(projectA.ok, true, projectA.detail)
  const projectB = app.createProject({
    name: '资源 B', cwd: work,
    roster: { commander: 'doubao', workers: ['kiro'], reviewers: ['claude-desktop'] },
    mounts: {
      skillCategories: { commander: [], worker: ['testing-qa'], reviewer: ['frontend-aesthetics'] },
      mcpMode: 'lazy',
      allowedServers: ['testhub'],
      directServers: ['testhub'],
    },
  })
  assert.equal(projectB.ok, true, projectB.detail)
  approvePlan(app, projectA.project)
  const taskId = createTask(app, projectA.project)
  const dispatched = await app.dispatchTask({
    sessionId: projectA.project.sessionId,
    taskId,
    memberId: 'antigravity',
    commandId: 'resource-dispatch-1',
    skillRefs: ['frontend-motion'],
  }, { kind: 'member', id: 'codex' })
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))
  const execution = app.runtime.getStatus(projectA.project.runId).executions.find((item) => item.executionId === dispatched.executionId)
  assert.equal(execution.skillDeliveries[0].id, 'frontend-motion')
  assert.equal(execution.skillDeliveries[0].kind, 'global')
  assert.match(execution.skillDeliveries[0].content, /按需读取/)
  assert.equal(execution.skillDeliveries[0].content.includes('# 前端动效'), false, '正文不能预载进派发上下文')
  assert.equal(dispatched.assignment.selectedSkills[0].id, 'frontend-motion')
  const acp = await waitFor(() => {
    try { return JSON.parse(readFileSync(join(work, 'resource-acp.json'), 'utf8')) } catch { return null }
  })
  assert.match(JSON.stringify(acp.params), /frontend-motion/)
  assert.equal(JSON.stringify(acp.params).includes('# 前端动效'), false, '实际执行提示只带索引')

  const reviewAcpTask = await waitFor(() => {
    const current = app.runtime.getTask({ taskId }, projectA.project.runId)
    return current.ok && current.task.state === 'review' ? current.task : null
  })
  assert.equal(reviewAcpTask.result?.executionId, dispatched.executionId)
  const review = await app.dispatchReview({
    sessionId: projectA.project.sessionId, taskId, memberId: 'cursor',
    commandId: 'resource-review-1', skillRefs: ['test-evidence'],
  }, { kind: 'member', id: 'codex' })
  assert.equal(review.ok, true, JSON.stringify(review))
  const reviewExecution = app.runtime.getStatus(projectA.project.runId).executions.find((item) => item.executionId === review.executionId)
  assert.equal(reviewExecution.skillDeliveries[0].id, 'test-evidence')
  assert.equal(reviewExecution.skillDeliveries[0].kind, 'global')
  const reviewAcp = await waitFor(() => {
    try {
      const parsed = JSON.parse(readFileSync(join(work, 'resource-acp.json'), 'utf8'))
      return JSON.stringify(parsed.params).includes('test-evidence') ? parsed : null
    } catch { return null }
  })
  assert.match(JSON.stringify(reviewAcp.params), /test-evidence/)

  const server = http.createServer(app.handler)
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${server.address().port}`
  const token = app.token
  t.after(() => new Promise((done) => server.close(done)))
  const lease = app.agentLease.acquire({ agentId: 'antigravity', projectId: projectA.project.projectId })
  assert.equal(lease.ok, true, lease.detail)

  const list = await toolCall(base, token, 'antigravity', 'concerto_list_skills', {})
  const listed = JSON.parse(list.content[0].text)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(listed.skills.map((skill) => skill.id), ['frontend-motion'])
  assert.equal(listed.skills.some((skill) => skill.id === 'test-evidence'), false)

  const readAllowed = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_read_skill', { skillId: 'frontend-motion' })).content[0].text)
  assert.equal(readAllowed.ok, true)
  assert.match(readAllowed.content, /前端动效/)
  const readReference = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_read_skill', { skillId: 'frontend-motion', referencePath: 'references/checklist.md' })).content[0].text)
  assert.equal(readReference.ok, true)
  const readDenied = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_read_skill', { skillId: 'test-evidence' })).content[0].text)
  assert.equal(readDenied.ok, false)
  assert.equal(readDenied.code, 'unauthorized')

  const searchAllowed = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_search_global_tools', { query: 'mock' })).content[0].text)
  assert.equal(searchAllowed.ok, true)
  assert.equal(searchAllowed.results.every((item) => item.server === 'design'), true)
  const beforeCalls = fake.calls.length
  const searchDenied = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_search_global_tools', { server: 'testhub' })).content[0].text)
  assert.equal(searchDenied.ok, false)
  assert.equal(searchDenied.code, 'unauthorized')
  assert.equal(fake.calls.length, beforeCalls, '未授权搜索不能拉起上游')

  const called = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_call_global_tool', { server: 'design', tool: 'make_mock', arguments: { layout: 'x' } })).content[0].text)
  assert.equal(called.ok, true)
  assert.equal(called.text, 'mock:make_mock')
  assert.equal(fake.byTool.get('make_mock'), 1)
  const callsBeforeDenied = fake.byTool.get('make_mock') ?? 0
  const callDenied = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_call_global_tool', { server: 'testhub', tool: 'make_mock' })).content[0].text)
  assert.equal(callDenied.ok, false)
  assert.equal(callDenied.code, 'unauthorized')
  assert.equal(fake.byTool.get('make_mock') ?? 0, callsBeforeDenied)

  // Reviewer 席位：与 Worker 共用同一项目授权入口，但只拿到 testing-qa。
  const reviewerLease = app.agentLease.acquire({ agentId: 'cursor', projectId: projectA.project.projectId })
  assert.equal(reviewerLease.ok, true, reviewerLease.detail)
  const reviewerList = JSON.parse((await toolCall(base, token, 'cursor', 'concerto_list_skills', {})).content[0].text)
  assert.deepEqual(reviewerList.skills.map((skill) => skill.id), ['test-evidence'])
  const reviewerRead = JSON.parse((await toolCall(base, token, 'cursor', 'concerto_read_skill', { skillId: 'test-evidence' })).content[0].text)
  assert.equal(reviewerRead.ok, true)
  assert.match(reviewerRead.content, /测试证据/)
  const reviewerDenied = JSON.parse((await toolCall(base, token, 'cursor', 'concerto_read_skill', { skillId: 'frontend-motion' })).content[0].text)
  assert.equal(reviewerDenied.ok, false)
  assert.equal(reviewerDenied.code, 'unauthorized')

  // 直出：先加载目录，再撤销授权；旧工具必须按新授权拒绝，且不能再拉起上游。
  app.updateMounts(projectA.project.projectId, {
    ...projectA.project.mounts,
    mcpMode: 'direct',
    allowedServers: ['design'],
    directServers: ['design'],
  })
  const toolsList = await rpc(base, token, {
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
  }, 'antigravity')
  const names = toolsList.result.tools.map((tool) => tool.name)
  assert.equal(names.includes('design__make_mock'), true, JSON.stringify(names))
  assert.equal(names.includes('testhub__make_mock'), false)
  const directCall = JSON.parse((await toolCall(base, token, 'antigravity', 'design__make_mock', { layout: 'direct' })).content[0].text)
  assert.equal(directCall.ok, true)

  app.updateMounts(projectA.project.projectId, {
    ...projectA.project.mounts,
    mcpMode: 'direct',
    allowedServers: ['testhub'],
    directServers: ['testhub'],
  })
  const revoked = JSON.parse((await toolCall(base, token, 'antigravity', 'design__make_mock', { layout: 'after-revoke' })).content[0].text)
  assert.equal(revoked.ok, false)
  assert.equal(revoked.code, 'unauthorized')
  const revokedTools = await rpc(base, token, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, 'antigravity')
  assert.equal(revokedTools.result.tools.some((tool) => tool.name === 'design__make_mock'), false)

  const removedRoster = app.updateRoster(projectA.project.projectId, { commander: 'codex', workers: ['trae'], reviewers: ['cursor'] })
  assert.equal(removedRoster.ok, true, JSON.stringify(removedRoster))
  const removed = JSON.parse((await toolCall(base, token, 'antigravity', 'concerto_list_skills', {})).content[0].text)
  assert.equal(removed.ok, false)
  assert.equal(['idle', 'unauthorized'].includes(removed.code), true, JSON.stringify(removed))

  // 跨项目：B 席位的 Worker 只能看到 testhub/testing-qa，不能借 A 的授权。
  const leaseB = app.agentLease.acquire({ agentId: 'kiro', projectId: projectB.project.projectId })
  assert.equal(leaseB.ok, true, leaseB.detail)
  const listB = JSON.parse((await toolCall(base, token, 'kiro', 'concerto_list_skills', {})).content[0].text)
  assert.equal(listB.ok, true)
  assert.deepEqual(listB.skills.map((skill) => skill.id), ['test-evidence'])
  const searchB = JSON.parse((await toolCall(base, token, 'kiro', 'concerto_search_global_tools', { server: 'design' })).content[0].text)
  assert.equal(searchB.ok, false)
  assert.equal(searchB.code, 'unauthorized')
})

test('mount normalization keeps legacy null vs explicit empty and survives reload', () => {
  const { root, work, stateDir } = tmpRoot('reload')
  const open = () => createDesktopApp({
    stateDir, homeDir: root, rendererDir: resolve('dist/renderer'), logger: quiet,
    config: { defaultCwd: work },
  })
  let app = open()
  const created = app.createProject({
    name: '兼容项目', cwd: work,
    roster: { commander: 'codex', workers: ['antigravity'], reviewers: ['cursor'] },
    mounts: { skillCategories: { commander: [], worker: ['frontend-aesthetics'], reviewer: [] }, mcpMode: 'lazy' },
  })
  assert.equal(created.ok, true, created.detail)
  const projectId = created.projectId ?? created.project.projectId
  assert.equal(app.workspaceStore.getProject(projectId).mounts.allowedServers, null)
  app.dispose()
  app = open()
  assert.equal(app.workspaceStore.getProject(projectId).mounts.allowedServers, null, '旧配置重开后仍是旧语义')

  const savedMounts = app.updateRoster(projectId, {
    ...app.workspaceStore.getProject(projectId).roster,
    mounts: {
      skillCategories: { commander: [], worker: ['frontend-aesthetics'], reviewer: [] },
      mcpMode: 'lazy', allowedServers: [], directServers: [],
    },
  })
  assert.equal(savedMounts.ok, true, JSON.stringify(savedMounts))
  assert.deepEqual(savedMounts.project.mounts.allowedServers, [])
  app.dispose()
  app = open()
  assert.deepEqual(app.workspaceStore.getProject(projectId).mounts.allowedServers, [], '显式空授权不能在保存/重载后退回全部')
  app.dispose()
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

  const legacy = normalizeMounts({ skillCategories: { worker: ['testing-qa'] }, mcpMode: 'lazy', directServers: ['x'] })
  assert.equal(legacy.allowedServers, null)
  assert.deepEqual(legacy.directServers, ['x'])
  const empty = normalizeMounts({ allowedServers: [], directServers: [] })
  assert.deepEqual(empty.allowedServers, [])
  assert.deepEqual(empty.directServers, [])

  const project = {
    projectId: 'p', roster: { commander: 'codex', workers: ['antigravity'], reviewers: [] },
    mounts: { skillCategories: { commander: [], worker: ['frontend-aesthetics'], reviewer: [] }, mcpMode: 'lazy', allowedServers: ['design'], directServers: ['design'] },
  }
  const access = resolveSeatResourceAccess(project, { memberId: 'antigravity', availableServers: ['design', 'testhub'] })
  assert.equal(access.ok, true)
  assert.deepEqual(access.allowedServers, ['design'])
  assert.deepEqual(access.directServers, [])
  const legacyAccess = resolveSeatResourceAccess({ ...project, mounts: { skillCategories: { worker: ['frontend-aesthetics'] } } }, {
    memberId: 'antigravity', availableServers: ['design', 'testhub'],
  })
  assert.equal(legacyAccess.legacyServerAccess, true)
  assert.deepEqual(legacyAccess.allowedServers, ['design', 'testhub'])
  const emptyAccess = resolveSeatResourceAccess({ ...project, mounts: { allowedServers: [] } }, {
    memberId: 'antigravity', availableServers: ['design', 'testhub'],
  })
  assert.deepEqual(emptyAccess.allowedServers, [])
})
