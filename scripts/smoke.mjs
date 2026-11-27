import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

const dir = mkdtempSync(join(os.tmpdir(), 'concerto-desk-'))
const srv = await createDesktopServer({ stateDir: dir, logger: { info() {}, warn() {}, error() {} } })
console.log('url', srv.url, 'token', srv.token.slice(0, 6))
const boot = srv.bootstrap()
console.log('agents', boot.agents.length, boot.agents.map((a) => a.id).join(','))
const created = srv.createProject({
  name: 'Smoke Project',
  cwd: dir,
  roster: { commander: 'codex', workers: ['claude-desktop'], reviewers: [] },
})
console.log('create', JSON.stringify(created).slice(0, 400))
const res = await fetch(`${srv.url}/concerto/desktop/bootstrap`, { headers: { 'x-concerto-token': srv.token } })
console.log('http', res.status)
const body = await res.json()
console.log('projects', body.projects.length, 'activeTab', body.activeTab)
const ses = await fetch(`${srv.url}/concerto/session?sessionId=${created.sessionId}`, { headers: { 'x-concerto-token': srv.token } })
console.log('session', ses.status, (await ses.json()).ok)
const shell = await fetch(`${srv.url}/?token=${encodeURIComponent(srv.token)}`)
const html = await shell.text()
console.log('renderer', shell.status, html.includes('window.__CONCERTO_BOOT__'), html.includes('/app.js'))
await srv.close()
rmSync(dir, { recursive: true, force: true })
