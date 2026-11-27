/**
 * Electron 主进程。
 *
 * 启动顺序：单实例锁 → 起桌面工作台服务（随机端口 + authToken）→ 建窗 → 加载回环 URL。
 * 渲染进程没有 Node 能力：只通过 preload 暴露的窄接口拿到目录选择与承载区上报。
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

const APP_ID = 'com.concerto.desktop'

let mainWindow = null
let desktopServer = null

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
  desktopServer = await createDesktopServer({
    rendererDir: join(app.getAppPath(), 'dist', 'renderer'),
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
  })

  ipcMain.handle('concerto:desktop-info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    apiBase: desktopServer?.apiBase ?? '/concerto',
    windowDocking: desktopServer?.windowDocker.capabilities() ?? null,
  }))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && desktopServer) createWindow(desktopServer.url)
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', async () => {
  try { await desktopServer?.close() } catch { /* 退出路径尽力而为 */ }
})
