import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

/* 冒烟全程隔离：状态/运行态/扫描/MCP 配置都落在临时目录，绝不读写真实家目录。 */
const dir = mkdtempSync(join(os.tmpdir(), 'concerto-desk-'))
const expect = (label, condition, extra = '') => {
  if (!condition) throw new Error(`smoke failed: ${label}${extra ? ` (${extra})` : ''}`)
  console.log('ok', label)
}

const srv = await createDesktopServer({
  stateDir: dir,
  config: { runtimePath: join(dir, 'runtime.json') },
  discovery: {
    homeDir: dir,
    env: {},
    execCommand: () => ({ ok: false, stdout: '', stderr: 'disabled in smoke', code: 1 }),
    fileExists: () => false,
    readText: () => '',
  },
  mcp: { homeDir: dir },
  logger: { info() {}, warn() {}, error() {} },
})
console.log('url', srv.url, 'token', srv.token.slice(0, 6))

const headers = { 'x-concerto-token': srv.token }
const boot = srv.bootstrap()
console.log('agents', boot.agents.length, boot.agents.map((a) => a.id).join(','))
expect('bootstrap agents', boot.agents.length === 11)
expect('desktop phase 5', boot.desktop?.phase === 5, JSON.stringify(boot.desktop))
expect('mcp hub url', /\/concerto\/mcp$/.test(boot.desktop?.mcpHub?.url ?? ''), boot.desktop?.mcpHub?.url)
expect('discovery summary', boot.discovery?.enabled === true && boot.discovery.installedCount === 0)

const created = srv.createProject({
  name: 'Smoke Project',
  cwd: dir,
  roster: { commander: 'codex', workers: ['claude-desktop'], reviewers: [] },
})
console.log('create', JSON.stringify(created).slice(0, 400))
expect('project created', created?.ok === true && Boolean(created.sessionId))

const res = await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers })
console.log('http', res.status)
expect('bootstrap http', res.status === 200)
const body = await res.json()
console.log('projects', body.projects.length, 'activeTab', body.activeTab)
expect('bootstrap projects', body.projects.some((project) => project.projectId === created.project?.projectId))

const discovery = await fetch(`${srv.url}/concerto/desktop/discovery?refresh=1`, { headers })
const discoveryBody = await discovery.json()
console.log('discovery', discovery.status, JSON.stringify(discoveryBody).slice(0, 220))
expect('discovery route', discovery.status === 200 && discoveryBody.enabled === true)

const initMcp = await fetch(`${srv.url}/concerto/mcp`, {
  method: 'POST',
  headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json', 'x-concerto-agent-id': 'codex' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
})
const initBody = await initMcp.json()
console.log('mcp', initMcp.status, JSON.stringify(initBody).slice(0, 200))
expect('mcp initialize', initMcp.status === 200 && initBody.result?.serverInfo?.name === 'concerto-desktop-hub')

const unauth = await fetch(`${srv.url}/concerto/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
expect('mcp rejects without token', unauth.status === 401, String(unauth.status))

const ses = await fetch(`${srv.url}/concerto/session?sessionId=${created.sessionId}`, { headers })
console.log('session', ses.status, (await ses.json()).ok)
expect('session route', ses.status === 200)

const shell = await fetch(`${srv.url}/?token=${encodeURIComponent(srv.token)}`)
const html = await shell.text()
console.log('renderer', shell.status, html.includes('window.__CONCERTO_BOOT__'), html.includes('/app.js'))
expect('renderer shell', shell.status === 200 && html.includes('window.__CONCERTO_BOOT__') && html.includes('/app.js'))

await srv.close()
rmSync(dir, { recursive: true, force: true })
console.log('smoke ok')
