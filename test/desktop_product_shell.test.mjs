import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { computeCanvasMode, shouldAttemptDock, needsConfigHint } from '../packages/concerto-ui/desktop_canvas.js'
import {
  resolveGuiExecutable,
  discoverDesktopAgents,
  invalidateDiscoveryCache,
} from '../packages/concerto-core/desktop/discovery.mjs'
import { createWindowDocker } from '../packages/concerto-core/desktop/window_docker.mjs'
import { WIN32_HELPER_SCRIPT } from '../packages/concerto-core/desktop/win32_bridge.mjs'

const read = (path) => readFileSync(resolve(path), 'utf8')

/* ------------------------------------------------------------------ */
/* Electron 窗口外壳：无菜单栏 + 一体化标题栏                             */
/* ------------------------------------------------------------------ */

test('electron shell removes the native menu bar and uses an integrated hidden title bar', () => {
  const main = read('electron/main.mjs')
  assert.ok(main.includes('Menu.setApplicationMenu(null)'), '必须彻底移除 File Edit View Window Help 菜单栏')
  assert.ok(main.includes('autoHideMenuBar: true'), 'BrowserWindow 必须自动隐藏菜单栏')
  assert.ok(main.includes("titleBarStyle: 'hidden'"), '必须启用 Windows 11 隐藏式一体化标题栏')
  assert.ok(main.includes('titleBarOverlay'), '必须启用标题栏按钮叠层')
  assert.ok(main.includes('concerto:set-titlebar-theme'), '主题切换必须能同步标题栏配色')
  assert.ok(main.includes('before-input-event'), '仅保留开发调试快捷键，绝不恢复菜单栏')
  assert.ok(main.includes('concerto:launch-agent'))
  assert.ok(main.includes('nativeWindowHandle'), '主进程必须把真实 Win32 HWND 传给窗口贴合')

  const preload = read('electron/preload.mjs')
  assert.ok(preload.includes('setTitleBarTheme'), 'preload 必须暴露标题栏主题同步 IPC')

  const topbar = read('packages/concerto-ui/components/TopProjectBar.jsx')
  assert.ok(topbar.includes('cc-topbar'), '顶栏必须保留可拖拽的项目条')

  const css = read('packages/concerto-ui/styles_workbench.js')
  assert.ok(css.includes('-webkit-app-region: drag'), '顶栏空白处必须可拖动窗口')
  assert.ok(css.includes('-webkit-app-region: no-drag'), '按钮/标签页必须排除在拖拽区之外')
  assert.ok(css.includes('env(titlebar-overlay-width, 138px)'), '右侧必须给窗口控制按钮预留安全区')
})

/* ------------------------------------------------------------------ */
/* 开发期占位痕迹清理                                                  */
/* ------------------------------------------------------------------ */

test('agent canvas carries no construction-placeholder text, coordinates, or diagonal stripes', () => {
  const app = read('packages/concerto-ui/App.jsx')
  const view = read('packages/concerto-ui/components/AgentWorkspaceView.jsx')
  const css = read('packages/concerto-ui/styles_workbench.js')
  for (const [name, source] of [['App.jsx', app], ['AgentWorkspaceView.jsx', view], ['styles_workbench.js', css]]) {
    assert.equal(source.includes('PHASE 3'), false, `${name} 不得残留 PHASE 3 占位文案`)
    assert.equal(source.includes('窗口贴合目标'), false, `${name} 不得残留施工占位文案`)
    assert.equal(source.includes('repeating-linear-gradient'), false, `${name} 不得残留黑灰斜纹施工底纹`)
  }
  assert.equal(view.includes('cc-dock-rect'), false, '不得再向用户裸露 1146×280 调试坐标')
  assert.equal(app.includes("currentView === 'team'"), false, '主工作台选中 Agent 时不得再无脑隐藏所有窗口')
  assert.ok(app.includes('computeCanvasMode'), '画布显隐必须走统一策略函数')
  assert.ok(view.includes('data-concerto-agent-toolbar'), '必须有极简工具条')
  assert.ok(view.includes('data-concerto-config-drawer'), '配置必须收进右上角抽屉')
  assert.ok(view.includes('launch-and-dock'), '未运行端必须有「启动并贴合」入口')
})

/* ------------------------------------------------------------------ */
/* 画布显隐与自动贴合契约                                               */
/* ------------------------------------------------------------------ */

test('canvas mode keeps a concrete agent canvas and hides only overview, overlays, or drawer', () => {
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: 'cursor' }), 'agent')
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: '' }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'p1', view: 'team', selectedAgentId: '' }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'p1', view: 'cursor', selectedAgentId: 'cursor' }), 'agent')
  assert.equal(computeCanvasMode({ tab: 'p1', view: 'cursor', selectedAgentId: 'cursor', center: true }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'p1', view: 'cursor', selectedAgentId: 'cursor', stage: true }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: 'cursor', palette: true }), 'hidden')
  assert.equal(computeCanvasMode({ tab: 'hub', selectedAgentId: 'cursor', configOpen: true }), 'hidden')
})

test('auto-dock is attempted only for a live canvas, native bridge, and a plausible running agent', () => {
  const running = { id: 'cursor', running: true, pids: [10], installed: true }
  const stopped = { id: 'cursor', running: false, pids: [], installed: true }
  const absent = { id: 'cursor', running: false, pids: [], installed: false }
  assert.equal(shouldAttemptDock({ canvasActive: true, hasBridge: true, agent: running }), true)
  assert.equal(shouldAttemptDock({ canvasActive: true, hasBridge: true, agent: stopped }), true, '已安装但未运行也尝试一次，以便发现已打开窗口')
  assert.equal(shouldAttemptDock({ canvasActive: true, hasBridge: true, agent: absent }), false)
  assert.equal(shouldAttemptDock({ canvasActive: false, hasBridge: true, agent: running }), false)
  assert.equal(shouldAttemptDock({ canvasActive: true, hasBridge: false, agent: running }), false)
  assert.equal(needsConfigHint({ id: 'doubao', capabilities: { mcp: true }, mcpStatus: 'app_managed' }), true)
  assert.equal(needsConfigHint({ id: 'doubao', capabilities: { mcp: true }, lastMcpSeenAt: '2026-01-01T00:00:00Z' }), false)
})

/* ------------------------------------------------------------------ */
/* 宿主联动 Z-order + Per-Monitor DPI v2                               */
/* ------------------------------------------------------------------ */

test('window_docker passes hostHwnd for host-linked Z-order and never uses HWND_TOPMOST', async () => {
  const calls = []
  const bridge = {
    supported: true,
    capabilities: () => ({ supported: true }),
    async findWindow() {
      return { ok: true, window: { hwnd: 501, pid: 10, processName: 'cursor', rect: { x: 0, y: 0, width: 800, height: 600 }, minimized: false } }
    },
    async positionWindow(params) {
      calls.push(params)
      return { ok: true, window: { rect: { x: params.x, y: params.y, width: params.width, height: params.height } } }
    },
    async hideWindow() { return { ok: true } },
    async restoreWindow() { return { ok: true } },
  }
  const docker = createWindowDocker({ bridge })
  const out = await docker.attachAgent({
    agentId: 'cursor',
    processNames: ['Cursor.exe'],
    hostScreenRect: { x: 100, y: 50, width: 1200, height: 800 },
    rect: { x: 10, y: 20, width: 300, height: 200 },
    scaleFactor: 1.5,
    hostHwnd: 987654,
  })
  assert.equal(out.ok, true)
  const position = calls.at(-1)
  assert.equal(position.hostHwnd, 987654, '必须把宿主 HWND 传给主进程 / bridge')
  assert.notEqual(position.topMost, true, '不得把外部窗口做成全系统 HWND_TOPMOST')
  assert.deepEqual(
    { x: position.x, y: position.y, width: position.width, height: position.height },
    { x: 165, y: 105, width: 450, height: 300 },
  )

  calls.length = 0
  await docker.syncHostBounds({ hostBounds: { x: 0, y: 0, width: 1000, height: 700 }, scaleFactor: 1, hostHwnd: 555001 })
  assert.equal(calls.at(-1).hostHwnd, 555001, '窗口移动/缩放后必须继续携带宿主 HWND')
})

test('win32 helper declares Per-Monitor DPI v2, a NOTOPMOST restore, and host-below Z-order', () => {
  const script = WIN32_HELPER_SCRIPT
  assert.ok(script.includes('SetProcessDpiAwarenessContext'), '必须声明 Per-Monitor DPI Aware v2 的进程级 API')
  assert.ok(script.includes('DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2'), '必须以 -4 上下文声明 PMv2')
  assert.ok(script.includes('SetThreadDpiAwarenessContext'), '必须在线程级再兜底一次，防止宿主清单覆盖')
  assert.ok(script.includes('SetProcessDPIAware'), '低版本 Windows 必须兜底到 System DPI Aware')
  assert.ok(script.includes('HWND_NOTOPMOST'), '还原时必须摘掉 TOPMOST')
  assert.ok(script.includes('Place($hostHwnd, $hwnd'), '必须把 Concerto 主窗口紧贴放在贴合窗口正后方一层')
  assert.ok(script.includes('SWP_NOMOVE -bor [ConcertoWin32]::SWP_NOSIZE'), '宿主联动只调整 Z-order，不得移动/缩放主窗口')
})

/* ------------------------------------------------------------------ */
/* 目录 / .cmd 解析真实 GUI .exe                                       */
/* ------------------------------------------------------------------ */

test('resolveGuiExecutable maps an install directory to the real GUI exe', () => {
  const dir = 'C:\\Apps\\Doubao\\Application'
  const tree = { [dir]: ['Doubao.exe', 'resources'] }
  const out = resolveGuiExecutable(dir, { processNames: ['Doubao.exe', 'doubao'] }, {
    platform: 'win32',
    fileExists: () => true,
    isDirectory: (p) => Boolean(tree[p]),
    readDir: (p) => tree[p] ?? [],
  })
  assert.equal(out, join(dir, 'Doubao.exe'))
})

test('resolveGuiExecutable walks up from a .cmd shim to the desktop .exe', () => {
  const base = 'C:\\DeepSeek Harness'
  const cmd = join(base, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  const tree = {
    [base]: ['DeepSeek Harness.exe', 'resources'],
    [join(base, 'resources')]: [],
    [join(base, 'resources', 'runtime')]: [],
    [join(base, 'resources', 'runtime', 'cli')]: [],
    [join(base, 'resources', 'runtime', 'cli', 'bin')]: [],
  }
  const out = resolveGuiExecutable(cmd, { processNames: ['DeepSeek Harness.exe', 'dsh'] }, {
    platform: 'win32',
    fileExists: () => true,
    isDirectory: (p) => Object.prototype.hasOwnProperty.call(tree, p),
    readDir: (p) => tree[p] ?? [],
  })
  assert.equal(out, join(base, 'DeepSeek Harness.exe'))
})

test('resolveGuiExecutable refuses to invent a GUI exe when none exists', () => {
  const dir = 'C:\\Apps\\Empty'
  const out = resolveGuiExecutable(dir, { processNames: ['Empty.exe'] }, {
    platform: 'win32',
    fileExists: () => true,
    isDirectory: () => true,
    readDir: () => ['readme.txt'],
  })
  assert.equal(out, '')
})

test('discovery reports a launchable GUI exe for a where-hit .cmd shim', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-gui-resolve-'))
  const base = join(dir, 'DeepSeek Harness')
  const bin = join(base, 'resources', 'runtime', 'cli', 'bin')
  try {
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(base, 'DeepSeek Harness.exe'), '')
    writeFileSync(join(bin, 'dsh.cmd'), '@echo off\r\n')
    invalidateDiscoveryCache()
    const out = discoverDesktopAgents({
      homeDir: dir,
      env: {},
      platform: 'win32',
      execCommand: (command, args) => {
        if (command === 'tasklist') return { ok: true, stdout: '', stderr: '' }
        if (command === 'where' && args?.[0] === 'dsh') return { ok: true, stdout: `${join(bin, 'dsh.cmd')}\r\n`, stderr: '' }
        return { ok: false, stdout: '', stderr: 'not found' }
      },
      forceRefresh: true,
    })
    const dsh = out.agents.find((agent) => agent.id === 'dsh')
    assert.equal(dsh.launchable, true, 'where 命中的 .cmd 必须被解析成真实 GUI .exe')
    assert.equal(resolve(dsh.launchPath), resolve(join(base, 'DeepSeek Harness.exe')))
    assert.equal(dsh.executablePath, join(bin, 'dsh.cmd'), '原始命中位置保留在 executablePath，便于如实展示')
  } finally {
    invalidateDiscoveryCache()
    rmSync(dir, { recursive: true, force: true })
  }
})