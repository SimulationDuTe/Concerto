/**
 * Electron 主进程。
 *
 * 启动顺序：单实例锁 → 起桌面工作台服务（随机端口 + authToken）→ 建窗 → 加载回环 URL。
 * 渲染进程没有 Node 能力：只通过 preload 暴露的窄接口拿到目录选择与承载区上报。
 */
import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { pathsFromApp } from './paths.mjs'

const APP_ID = 'com.concerto.desktop'

/**
 * 运行态目录（`teams.json`、自定义端 Manifest、Skill/MCP 索引都落在这里）。
 * 默认 `~/.concerto`；`CONCERTO_STATE_DIR` 仅用于打包态实测 / 运维隔离，指向临时目录，
 * 不是可远程利用的开关：它只能改「配置与运行态写在哪」，不改变任何鉴权或执行边界。
 */
function stateDirOverride() {
  const raw = typeof process.env.CONCERTO_STATE_DIR === 'string' ? process.env.CONCERTO_STATE_DIR.trim() : ''
  return raw || undefined
}

let mainWindow = null
let desktopServer = null
let boundsSyncTimer = null

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

function syncDockedWindows() {
  if (!desktopServer || !mainWindow) return
  const bounds = mainWindow.getContentBounds()
  const display = screen.getDisplayMatching(bounds)
  desktopServer.windowDocker.syncHostBounds({
    hostBounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    scaleFactor: display.scaleFactor,
  }).catch(() => { /* 窗口已被用户关闭时静默清理 */ })
}

function scheduleBoundsSync() {
  if (boundsSyncTimer) return
  boundsSyncTimer = setTimeout(() => {
    boundsSyncTimer = null
    syncDockedWindows()
  }, 16)
  boundsSyncTimer.unref?.()
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#0f1115',
    title: 'Concerto',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  })
  mainWindow.once('ready-to-show', () => mainWindow.show())
  // Phase 3：主窗口移动 / 缩放 / 最小化 / 还原时，贴合窗口跟随（16ms 节流由 windowDocker 再兜一层）。
  mainWindow.on('move', scheduleBoundsSync)
  mainWindow.on('resize', scheduleBoundsSync)
  mainWindow.on('focus', scheduleBoundsSync)
  mainWindow.on('minimize', () => { desktopServer?.windowDocker.hideAllExcept(null).catch(() => {}) })
  mainWindow.on('restore', () => { syncDockedWindows() })
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) shell.openExternal(target)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target !== url) event.preventDefault()
  })
  mainWindow.loadURL(url)
  mainWindow.on('closed', () => { mainWindow = null })
}

app.whenReady().then(async () => {
  app.setAppUserModelId(APP_ID)
  // Phase 5：打包态 renderer 在 asar 内可读，但 mcp-stdio-proxy 必须指向 asar.unpacked 的真实文件，
  // 否则外部桌面端用系统 node 启动代理时会报 ENOENT（Electron 打包最常见的坑）。
  const paths = pathsFromApp(app)
  desktopServer = await createDesktopServer({
    stateDir: stateDirOverride(),
    rendererDir: paths.rendererDir,
    mcp: { proxyPath: paths.proxyPath },
    // Phase 2：真实桌面壳开启本机只读扫描与常驻 MCP Hub；测试/冒烟必须显式传隔离目录。
    discovery: {},
  })
  createWindow(desktopServer.url)

  ipcMain.handle('concerto:pick-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择项目工作目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.on('concerto:dock-rect', (_event, payload) => {
    if (!desktopServer || !payload?.agentId) return
    const rect = payload.rect ?? {}
    desktopServer.windowDocker.dock({
      windowId: `agent:${payload.agentId}`,
      hostRect: rect,
      childRect: rect,
    })
    const updated = desktopServer.windowDocker.updateCssRect(payload.agentId, rect)
    if (updated?.updated) scheduleBoundsSync()
  })

  ipcMain.handle('concerto:dock-agent', async (_event, payload = {}) => {
    if (!desktopServer) return { ok: false, code: 'host_unavailable' }
    const action = String(payload.action ?? 'dock')
    if (action === 'hide_all') return desktopServer.windowDocker.hideAllExcept(payload.activeAgentId ?? null)
    const agentId = String(payload.agentId ?? '').trim()
    if (!agentId) return { ok: false, code: 'invalid', detail: 'agentId required' }
    if (action === 'undock') return desktopServer.windowDocker.detachAgent(agentId)
    const bounds = mainWindow?.getContentBounds() ?? null
    const display = bounds ? screen.getDisplayMatching(bounds) : null
    const scaleFactor = Number(payload.scaleFactor) || display?.scaleFactor || 1
    return desktopServer.windowDocker.attachAgent({
      agentId,
      pids: Array.isArray(payload.pids) ? payload.pids : [],
      processNames: Array.isArray(payload.processNames) ? payload.processNames : [],
      hostScreenRect: bounds
        ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
        : { x: 0, y: 0, width: 0, height: 0 },
      rect: payload.rect ?? null,
      scaleFactor,
    })
  })

  ipcMain.handle('concerto:hide-docked', () => (
    desktopServer ? desktopServer.windowDocker.hideAllExcept(null) : { ok: false, code: 'host_unavailable' }
  ))

  // Phase 3：由主进程拉起本机 Agent 可执行文件，并只在该进程上开启本地 CDP 调试端口。
  ipcMain.handle('concerto:launch-agent', async (_event, payload = {}) => {
    const executablePath = String(payload.executablePath ?? '').trim()
    if (!executablePath) return { ok: false, code: 'invalid', detail: 'executablePath required' }
    if (!existsSync(executablePath)) return { ok: false, code: 'not_found', detail: `可执行文件不存在：${executablePath}` }
    const args = Array.isArray(payload.args) ? payload.args.map((value) => String(value)) : []
    const cdpPort = Number(payload.cdpPort)
    const withPort = Number.isInteger(cdpPort) && cdpPort > 0
    if (withPort && !args.some((arg) => arg.startsWith('--remote-debugging-port'))) {
      args.push(`--remote-debugging-port=${cdpPort}`)
    }
    try {
      const child = spawn(executablePath, args, { detached: true, stdio: 'ignore', cwd: payload.cwd || undefined })
      child.unref()
      return { ok: true, pid: child.pid ?? null, cdpPort: withPort ? cdpPort : null }
    } catch (error) {
      return { ok: false, code: 'spawn_failed', detail: String(error?.message || error) }
    }
  })

  ipcMain.handle('concerto:desktop-info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    apiBase: desktopServer?.apiBase ?? '/concerto',
    windowDocking: desktopServer?.windowDocker.capabilities() ?? null,
    scaleFactor: mainWindow ? screen.getDisplayMatching(mainWindow.getContentBounds()).scaleFactor : 1,
  }))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && desktopServer) createWindow(desktopServer.url)
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  if (!desktopServer) return
  event.preventDefault()
  Promise.resolve()
    .then(() => desktopServer?.windowDocker.restoreAll())
    .catch(() => { /* 退出路径尽力而为 */ })
    .then(() => desktopServer?.close())
    .catch(() => { /* 退出路径尽力而为 */ })
    .finally(() => app.quit())
})
