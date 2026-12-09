import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  buildAgentCatalog,
  candidateAgents,
  capabilityBadge,
  categoryLabel,
  getCatalogAgent,
  isLiteReflowAgent,
  mcpConfigModeOf,
  primaryAgents,
  PRIMARY_AGENT_IDS,
  CANDIDATE_AGENT_IDS,
} from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { createAgentLeaseManager } from '../packages/concerto-core/desktop/agent_lease.mjs'
import { createWorkspaceStore, WORKSPACE_HUB_TAB } from '../packages/concerto-core/desktop/workspace_store.mjs'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

test('agent_catalog exposes 9 primary + 2 candidate desktop agents with honest doubao work_mcp capability', () => {
  const catalog = buildAgentCatalog()
  assert.equal(catalog.length, 11)
  assert.deepEqual(
    PRIMARY_AGENT_IDS,
    ['antigravity', 'cursor', 'dsh', 'codex', 'doubao', 'claude-desktop', 'trae', 'workbuddy', 'opencode'],
  )
  assert.deepEqual(CANDIDATE_AGENT_IDS, ['huawei-madao', 'kiro'])
  assert.equal(primaryAgents(catalog).length, 9)
  assert.equal(candidateAgents(catalog).length, 2)
  assert.ok(catalog.every((agent) => agent.nativeEmbedding))
  assert.equal(getCatalogAgent('workbuddy', catalog).dispatchable, false)
  assert.equal(getCatalogAgent('opencode', catalog).connectorId, 'opencode')

  // 豆包工作端（Agent Mode）：支持本地 stdio MCP，但连接器定义保存在账号侧 → 应用内配置型（app_managed）。
  const doubao = getCatalogAgent('doubao', catalog)
  assert.equal(doubao.category, 'work_mcp')
  assert.equal(doubao.capabilities.mcp, true, '应用内「新增自定义连接器」支持 stdio，可如实标注 mcp:true')
  assert.equal(doubao.capabilities.protocol, false)
  assert.equal(doubao.capabilities.codeWorkspace, true)
  assert.equal(doubao.capabilities.canLead, true)
  assert.equal(doubao.capabilities.canWork, true)
  assert.equal(doubao.capabilities.canReview, true)
  assert.equal(doubao.mcpConfigMode, 'app_managed')
  assert.equal(mcpConfigModeOf(doubao), 'app_managed')
  assert.equal(capabilityBadge(doubao).key, 'mcp')
  assert.match(capabilityBadge(doubao).label, /应用内配置/)
  assert.equal(categoryLabel('work_mcp'), '本地工作端 · 应用内 MCP')
  assert.ok(doubao.installHints.includes('%LOCALAPPDATA%/Doubao/Application/app'))
  assert.ok(doubao.installHints.includes('%LOCALAPPDATA%/Programs/Doubao'), '保留旧版安装目录兜底')
  assert.deepEqual(doubao.mcpConfigPaths, [], '应用内配置型不虚构本地配置文件')
  assert.equal(doubao.skillTargets.length, 1)
  assert.equal(doubao.skillTargets[0].kind, 'skills')
  assert.match(doubao.skillTargets[0].dir, /workspace\/\.user_skills$/)
  assert.deepEqual([...doubao.triggerOrder], ['uia'])
  assert.equal(isLiteReflowAgent(doubao), true, '未连上 MCP 时仍可走轻回流兜底收卷')

  const cursor = getCatalogAgent('cursor', catalog)
  assert.equal(cursor.capabilities.mcp, true)
  assert.equal(cursor.capabilities.codeWorkspace, true)
  assert.equal(cursor.mcpConfigMode, 'file')
  assert.equal(capabilityBadge(cursor).key, 'mcp')
  assert.equal(isLiteReflowAgent(cursor), false)
})

test('agent_lease enforces single-instance cross-project locking with FIFO queue and auto-handoff', () => {
  const grants = []
  const leaseMgr = createAgentLeaseManager({ catalog: buildAgentCatalog() })
  leaseMgr.onGrant((evt) => grants.push(evt))

  const a1 = leaseMgr.acquire({ agentId: 'cursor', projectId: 'proj-A', taskId: 'task-1' })
  assert.equal(a1.ok, true)
  assert.equal(a1.granted, true)
  assert.equal(leaseMgr.leaseOf('cursor').projectId, 'proj-A')

  // Idempotent replay by same project does not duplicate queue
  const replay = leaseMgr.acquire({ agentId: 'cursor', projectId: 'proj-A', taskId: 'task-1' })
  assert.equal(replay.granted, true)
  assert.equal(replay.replayed, true)

  // Second and third projects queue in FIFO order
  const b1 = leaseMgr.acquire({ agentId: 'cursor', projectId: 'proj-B', taskId: 'task-2' })
  assert.equal(b1.ok, true)
  assert.equal(b1.granted, false)
  assert.equal(b1.queued, true)
  assert.equal(b1.position, 1)

  const c1 = leaseMgr.acquire({ agentId: 'cursor', projectId: 'proj-C', taskId: 'task-3' })
  assert.equal(c1.queued, true)
  assert.equal(c1.position, 2)

  // Foreign project cannot release proj-A's lease
  const badRelease = leaseMgr.release('cursor', { projectId: 'proj-B' })
  assert.equal(badRelease.ok, false)
  assert.equal(badRelease.code, 'conflict')

  // Releasing proj-A automatically hands off to proj-B
  const relA = leaseMgr.release('cursor', { projectId: 'proj-A' })
  assert.equal(relA.ok, true)
  assert.equal(relA.handedOff.projectId, 'proj-B')
  assert.equal(leaseMgr.leaseOf('cursor').projectId, 'proj-B')

  // Force reclaim hands off to proj-C
  const rec = leaseMgr.forceReclaim('cursor', 'timeout')
  assert.equal(rec.reclaimed, true)
  assert.equal(rec.handedOff.projectId, 'proj-C')
  assert.equal(leaseMgr.leaseOf('cursor').projectId, 'proj-C')

  // Offline revokes active lease and rejects new acquisitions until back online
  const off = leaseMgr.setAvailability('cursor', false)
  assert.equal(off.state, 'offline')
  assert.equal(off.revoked.projectId, 'proj-C')
  assert.equal(leaseMgr.acquire({ agentId: 'cursor', projectId: 'proj-D' }).code, 'offline')
  assert.equal(leaseMgr.setAvailability('cursor', true).state, 'idle')
  assert.ok(grants.length >= 3)
})

test('workspace_store persists projects atomically and quarantines corrupt files on reload', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-ws-'))
  try {
    const ws = createWorkspaceStore({ stateDir: dir })
    assert.equal(ws.getActiveTab(), WORKSPACE_HUB_TAB)

    const p1 = ws.createProject({
      name: 'Alpha',
      cwd: dir,
      teamId: 'alpha',
      sessionId: 'sess-a',
      runId: 'run-a',
      roster: { commander: 'antigravity', workers: ['cursor'], reviewers: ['codex'] },
    })
    assert.equal(p1.ok, true)
    assert.equal(ws.getActiveTab(), p1.project.projectId)
    ws.setAutomationPaused(true)

    const reloaded = createWorkspaceStore({ stateDir: dir })
    assert.equal(reloaded.listProjects().length, 1)
    assert.equal(reloaded.listProjects()[0].roster.commander, 'antigravity')
    assert.equal(reloaded.isAutomationPaused(), true)

    // Corrupt file recovery does not throw
    writeFileSync(ws.filePath, '{corrupt-json', 'utf8')
    const recovered = createWorkspaceStore({ stateDir: dir })
    assert.equal(recovered.listProjects().length, 0)
    assert.equal(recovered.getActiveTab(), WORKSPACE_HUB_TAB)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop_server enforces auth, manages cross-project single-instance leases, and serves renderer shell', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-dsrv-'))
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {} },
  })
  try {
    // Rejects cross-origin/unauthenticated desktop API call
    const unauth = await fetch(`${srv.url}/concerto/desktop/bootstrap`, {
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(unauth.status, 401)

    const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
    const bootRes = await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })
    assert.equal(bootRes.status, 200)
    const boot = await bootRes.json()
    assert.equal(boot.ok, true)
    assert.equal(boot.agents.length, 11)

    // Create Project 1 seating antigravity + cursor
    const p1Res = await fetch(`${srv.url}/concerto/desktop/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '项目一',
        cwd: dir,
        roster: { commander: 'antigravity', workers: ['cursor'], reviewers: [] },
      }),
    })
    assert.equal(p1Res.status, 200)
    const p1 = await p1Res.json()
    assert.equal(p1.ok, true)
    assert.equal(p1.leases.every((item) => item.granted === true), true)

    // Create Project 2 reusing cursor as worker -> cursor lease queues instead of double-booking!
    const p2Res = await fetch(`${srv.url}/concerto/desktop/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '项目二',
        cwd: dir,
        roster: { commander: 'codex', workers: ['cursor'], reviewers: [] },
      }),
    })
    assert.equal(p2Res.status, 200)
    const p2 = await p2Res.json()
    assert.equal(p2.ok, true)
    const cursorLease2 = p2.leases.find((item) => item.agentId === 'cursor')
    assert.equal(cursorLease2.queued, true)
    assert.equal(cursorLease2.blockedBy.projectId, p1.project.projectId)

    // Runtime session is bound and readable
    const sesRes = await fetch(`${srv.url}/concerto/session?sessionId=${encodeURIComponent(p1.sessionId)}`, { headers })
    assert.equal(sesRes.status, 200)
    const ses = await sesRes.json()
    assert.equal(ses.ok, true)
    assert.equal(ses.snapshot.commander?.id ?? ses.commanderId, 'antigravity')

    // Removing Project 1 hands cursor lease over to Project 2 automatically
    const delRes = await fetch(`${srv.url}/concerto/desktop/projects/${encodeURIComponent(p1.project.projectId)}`, {
      method: 'DELETE',
      headers,
    })
    assert.equal(delRes.status, 200)
    assert.equal(srv.agentLease.leaseOf('cursor').projectId, p2.project.projectId)

    // Global automation pause toggle works and blocks new project creation while paused
    const pauseRes = await fetch(`${srv.url}/concerto/desktop/automation-pause`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ paused: true }),
    })
    assert.equal((await pauseRes.json()).automationPaused, true)
    const blockedCreate = await fetch(`${srv.url}/concerto/desktop/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Paused', cwd: dir, roster: { commander: 'dsh', workers: ['trae'] } }),
    })
    assert.equal(blockedCreate.status, 412)

    // Static renderer shell injects boot token and theme.css
    const htmlRes = await fetch(`${srv.url}/?token=${encodeURIComponent(srv.token)}`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /window\.__CONCERTO_BOOT__/)
    assert.match(html, /theme\.css/)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built renderer exposes conversation workbench hooks and drops team panel navigation', () => {
  const bundle = readFileSync(resolve('dist/renderer/app.js'), 'utf8')
  const themeCss = readFileSync(resolve('dist/renderer/theme.css'), 'utf8')

  for (const hook of [
    'data-concerto-top-bar',
    'data-concerto-agent-bookmarks',
    'data-concerto-project-sidebar',
    'data-concerto-agent-view',
    'data-concerto-collab-bar',
    'data-concerto-plan',
    'data-concerto-delegation-evidence-section',
    'cc-conversation-history',
  ]) {
    assert.ok(bundle.includes(hook), `expected built renderer bundle to include ${hook}`)
  }
  assert.doesNotMatch(bundle, /data-concerto-(?:open-project-panel|role-stage|team-view)|cc-project-panel/)
  assert.match(themeCss, /:root\s*\{/)
  assert.match(themeCss, /html\[data-theme="dark"\]\s*\{/)
})
