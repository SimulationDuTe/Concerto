/**
 * Electron 主进程。
 *
 * 启动顺序：单实例锁 → 起桌面工作台服务（随机端口 + authToken）→ 建窗 → 加载回环 URL。
 * 渲染进程没有 Node 能力：只通过 preload 暴露的窄接口拿到目录选择与承载区上报。
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { getCatalogAgent } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { resolveGuiExecutable } from '../packages/concerto-core/desktop/discovery.mjs'
import { pathsFromApp } from './paths.mjs'

const APP_ID = 'com.concerto.desktop'
const TITLEBAR_HEIGHT = 48
const TITLEBAR_THEME = {
  dark: { color: '#0f1115', symbolColor: '#e6edf3' },
  light: { color: '#f5f7fa', symbolColor: '#1b1f24' },
}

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
let quitState = 'running'
const pendingAgentLaunches = new Set()
const launchedWindows = new Map()

async function spawnAgent(executablePath, args, options, appUserModelId = null) {
  const launch = (async () => {
    const child = spawn(executablePath, args, { detached: true, stdio: 'ignore', ...options })
    await once(child, 'spawn')
    child.unref()
    if (process.platform === 'win32') {
      const launchedAt = Date.now()
      if (appUserModelId) launchedWindows.set(appUserModelId, { appUserModelId, launchedAt })
      else {
        launchedWindows.set(child.pid, {
          pid: child.pid,
          executablePath,
          launchedAt,
          isRunning: () => child.exitCode === null && child.signalCode === null,
        })
        child.once('exit', () => launchedWindows.delete(child.pid))
      }
    }
    return child
  })()
  pendingAgentLaunches.add(launch)
  try {
    return await launch
  } finally {
    pendingAgentLaunches.delete(launch)
  }
}

/** 读取 Electron 主窗口真实 Win32 HWND，交给 windowDocker 做宿主联动 Z-order。 */
function nativeWindowHandle(win = mainWindow) {
  try {
    const buffer = win?.getNativeWindowHandle?.()
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) return null
    const value = buffer.length >= 8 ? buffer.readBigUInt64LE(0) : BigInt(buffer.readUInt32LE(0))
    const hwnd = Number(value)
    return Number.isSafeInteger(hwnd) && hwnd > 0 ? hwnd : null
  } catch {
    return null
  }
}

/** 一体式标题栏：随暗/亮主题同步窗口控制按钮的底色与图标色。 */
function applyTitleBarTheme(dark = true) {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  try {
    mainWindow.setTitleBarOverlay({
      ...(TITLEBAR_THEME[dark ? 'dark' : 'light']),
      height: TITLEBAR_HEIGHT,
    })
    return true
  } catch {
    return false
  }
}

/**
 * 启动前把目录 / `.cmd` / `.bat` 解析成真实 GUI `.exe`；解析不出返回空串，绝不盲目 spawn。
 * 这是渲染进程兜底之外的第二道防线（`discovery` 已优先给出 `launchPath`）。
 */
function launchExecutableFor(rawPath, processNames = []) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return ''
  let isDir = false
  try { isDir = statSync(raw).isDirectory() } catch { isDir = false }
  if (!isDir && /\.exe$/i.test(raw)) return raw
  if (isDir || /\.(cmd|bat)$/i.test(raw)) {
    return resolveGuiExecutable(raw, { processNames }, {
      platform: process.platform,
      fileExists: existsSync,
    }) || ''
  }
  return raw
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    else if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  })
}

function syncDockedWindows() {
  if (!desktopServer || !mainWindow || mainWindow.isMinimized() || quitState !== 'running') return
  const bounds = mainWindow.getContentBounds()
  const display = screen.getDisplayMatching(bounds)
  const hostHwnd = nativeWindowHandle(mainWindow)
  desktopServer.windowDocker.syncHostBounds({
    hostBounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    scaleFactor: display.scaleFactor,
    hostHwnd,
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
    show: true,
    // Windows 11 现代一体化标题栏：隐藏原生蓝白标题栏，窗口控制按钮叠加进顶栏空白区。
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...TITLEBAR_THEME.dark, height: TITLEBAR_HEIGHT },
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  })
  // 只保留开发调试快捷键，绝不重新显示 `File Edit View Window Help` 菜单栏。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = String(input.key || '').toLowerCase()
    const wantsDevtools = (input.control && input.shift && key === 'i') || key === 'f12'
    if (!wantsDevtools) return
    event.preventDefault()
    mainWindow.webContents.toggleDevTools()
  })
  // Phase 3：主窗口移动 / 缩放 / 最小化 / 还原时，贴合窗口跟随（16ms 节流由 windowDocker 再兜一层）。
  mainWindow.on('move', scheduleBoundsSync)
  mainWindow.on('resize', scheduleBoundsSync)
  mainWindow.on('focus', () => {
    scheduleBoundsSync()
    // 统一协议会话无原生子窗贴合时，切回主窗口立即把键盘焦点还给渲染层输入框（支持 Alt+Tab 切回直接打字）。
    if (desktopServer && desktopServer.windowDocker.attachedAgentIds().length === 0) {
      try { mainWindow?.webContents?.focus() } catch { /* ignore */ }
    }
  })
  mainWindow.on('minimize', () => { desktopServer.windowDocker.setHostSuspended(true).catch(console.warn) })
  mainWindow.on('restore', () => {
    syncDockedWindows()
    desktopServer.windowDocker.setHostSuspended(false).catch(console.warn)
    if (desktopServer && desktopServer.windowDocker.attachedAgentIds().length === 0) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.focus() } catch { /* ignore */ }
        }
      }, 30).unref?.()
    }
  })
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) shell.openExternal(target)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target !== url) event.preventDefault()
  })
  mainWindow.loadURL(url).catch((error) => {
    if (quitState !== 'running' || !mainWindow || mainWindow.isDestroyed()) return
    console.error(error)
    dialog.showErrorBox('无法打开 Concerto 窗口', String(error?.message ?? error))
    app.quit()
  })
  mainWindow.on('close', (event) => {
    if (process.platform !== 'win32' || quitState === 'done') return
    // A native child must be detached before Windows destroys the host HWND.
    event.preventDefault()
    if (quitState === 'running') setImmediate(() => app.quit())
  })
  mainWindow.on('closed', () => { mainWindow = null })
}

app.whenReady().then(async () => {
  if (!gotLock) return
  app.setAppUserModelId(APP_ID)
  // 彻底移除原生菜单栏：Windows 上不再出现 `File Edit View Window Help` 一整行。
  try { Menu.setApplicationMenu(null) } catch { /* 平台差异：尽力而为 */ }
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
    const hwnd = nativeWindowHandle(mainWindow)
    if (hwnd) desktopServer.windowDocker.setHostHwnd(hwnd)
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
    const agent = getCatalogAgent(agentId)
    let nativeOptions = {}
    if (process.platform === 'win32' && agent?.nativeEmbedding) {
      const appUserModelId = agent.windowsAppId
      const executablePath = appUserModelId ? '' : desktopServer.findDiscoveredAgent(agent.id)?.launchPath
      if (!appUserModelId && !executablePath) return { ok: false, code: 'gui_not_found', detail: '未检测到桌面 App' }
      // 默认走宿主联动 Z-order 顶层贴合（embedded: false）：保持 Chromium/Electron 原厂窗口为真正顶层窗口，
      // 避免跨进程 SetParent 导致 Antigravity / 豆包等丢失键盘焦点与中文输入；显式传 embedded: true 时仍保留原生子窗模式。
      nativeOptions = {
        appUserModelId,
        executablePath,
        embedded: payload.embedded === true,
        hostPid: process.pid,
      }
    }
    const bounds = mainWindow?.getContentBounds() ?? null
    const display = bounds ? screen.getDisplayMatching(bounds) : null
    const scaleFactor = Number(payload.scaleFactor) || display?.scaleFactor || 1
    return desktopServer.windowDocker.attachAgent({
      agentId,
      ...nativeOptions,
      pids: Array.isArray(payload.pids) ? payload.pids : [],
      processNames: Array.isArray(payload.processNames) ? payload.processNames : [],
      hostScreenRect: bounds
        ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
        : { x: 0, y: 0, width: 0, height: 0 },
      rect: payload.rect ?? null,
      scaleFactor,
      hostHwnd: nativeWindowHandle(mainWindow),
    })
  })

  ipcMain.handle('concerto:hide-docked', () => (
    desktopServer ? desktopServer.windowDocker.hideAllExcept(null) : { ok: false, code: 'host_unavailable' }
  ))

  // Phase 3：由主进程拉起本机 Agent 可执行文件，并只在该进程上开启本地 CDP 调试端口。
  ipcMain.handle('concerto:launch-agent', async (_event, payload = {}) => {
    if (quitState !== 'running') return { ok: false, code: 'closing' }
    const agent = getCatalogAgent(payload.agentId)
    if (agent?.windowsAppId) {
      const installed = process.platform === 'win32' && desktopServer?.findDiscoveredAgent(agent.id)?.windowsAppInstalled
      if (!installed) return { ok: false, code: 'gui_not_found', detail: '未检测到 Codex 桌面 App' }
      try {
        const explorerPath = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe')
        await spawnAgent(explorerPath, [`shell:AppsFolder\\${agent.windowsAppId}`], {}, agent.windowsAppId)
        return { ok: true }
      } catch (error) {
        return { ok: false, code: 'spawn_failed', detail: String(error?.message || error) }
      }
    }
    if (process.platform === 'win32' && agent?.nativeEmbedding) {
      const executablePath = desktopServer?.findDiscoveredAgent(agent.id)?.launchPath
      if (!executablePath || !existsSync(executablePath)) {
        return { ok: false, code: 'gui_not_found', detail: '未检测到桌面 App' }
      }
      try {
        const child = await spawnAgent(executablePath, [], { cwd: dirname(executablePath) })
        return { ok: true, pid: child.pid, executablePath }
      } catch (error) {
        return { ok: false, code: 'spawn_failed', detail: String(error?.message || error) }
      }
    }
    const rawExecutable = String(payload.executablePath ?? '').trim()
    if (!rawExecutable) return { ok: false, code: 'invalid', detail: 'executablePath required' }
    if (!existsSync(rawExecutable)) return { ok: false, code: 'not_found', detail: `可执行文件不存在：${rawExecutable}` }
    const processNames = Array.isArray(payload.processNames) ? payload.processNames.map((value) => String(value)) : []
    const executablePath = launchExecutableFor(rawExecutable, processNames)
    if (!executablePath) {
      return {
        ok: false,
        code: 'gui_not_found',
        detail: `只找到目录或 CLI 包装脚本，未解析到真实 GUI .exe：${rawExecutable}`,
      }
    }
    const args = Array.isArray(payload.args) ? payload.args.map((value) => String(value)) : []
    const cdpPort = Number(payload.cdpPort)
    const withPort = Number.isInteger(cdpPort) && cdpPort > 0
    if (withPort && !args.some((arg) => arg.startsWith('--remote-debugging-port'))) {
      args.push(`--remote-debugging-port=${cdpPort}`)
    }
    try {
      const child = await spawnAgent(executablePath, args, { cwd: payload.cwd || undefined })
      return { ok: true, pid: child.pid ?? null, executablePath, cdpPort: withPort ? cdpPort : null }
    } catch (error) {
      return { ok: false, code: 'spawn_failed', detail: String(error?.message || error) }
    }
  })

  ipcMain.handle('concerto:set-titlebar-theme', (_event, payload = {}) => applyTitleBarTheme(payload?.dark !== false))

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
}).catch((error) => {
  console.error(error)
  dialog.showErrorBox('Concerto 启动失败', String(error?.message ?? error))
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (quitState === 'done' || !desktopServer) return
  event.preventDefault()
  if (quitState === 'closing') return
  quitState = 'closing'
  Promise.allSettled(pendingAgentLaunches)
    .then(async () => {
      const [winClose, sessionClose] = await Promise.all([
        desktopServer.windowDocker.closeManagedWindows([...launchedWindows.values()]),
        desktopServer.sessionManager.closeAll({ timeoutMs: 4000 }),
      ])
      return { ...winClose, sessionClose }
    })
    .then(async ({ blocked, failed, sessionClose }) => {
      if (blocked) {
        quitState = 'running'
        dialog.showErrorBox('无法退出 Concerto', 'Agent 窗口尚未安全脱离。请稍后再关工作台。')
        return
      }
      const lingeringSessions = Array.isArray(sessionClose?.alivePids) ? sessionClose.alivePids : []
      if (failed || lingeringSessions.length > 0) {
        const sessionNote = lingeringSessions.length > 0
          ? `\n仍有受管协议进程未退出：${lingeringSessions.map((p) => `${p.agentId || 'agent'} (PID ${p.pid})`).join('、')}`
          : ''
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: '部分 Agent 尚未退出',
          message: `请处理 Agent 的保存或退出提示，再关闭工作台。${sessionNote}`,
          buttons: ['返回工作台', '仅退出工作台'],
          defaultId: 0,
          cancelId: 0,
        })
        if (response === 0) {
          desktopServer.windowDocker.cancelClose()
          quitState = 'running'
          return
        }
      }
      await desktopServer.close().catch(console.warn)
      quitState = 'done'
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close()
      app.quit()
    })
    .catch((error) => {
      quitState = 'running'
      console.warn(error)
      dialog.showErrorBox('无法退出 Concerto', 'Agent 窗口清理失败。请稍后再关工作台。')
    })
})
