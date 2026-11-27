/**
 * Electron 打包态 / 开发态的路径解析（Phase 5）。
 *
 * 打包后 `app.getAppPath()` 指向 `resources/app.asar`，但**外部桌面端要用系统 node 启动
 * `mcp-stdio-proxy.mjs`**，asar 内部的文件对外部进程不可见，因此该文件必须同时
 * 通过 `asarUnpack` 解包到 `resources/app.asar.unpacked/**`，注入的 MCP 配置也必须指向解包路径。
 *
 * 这里集中做纯字符串推导（不 import electron），单测可完全离线验证两条分支。
 */
import { join, resolve } from 'node:path'

const PROXY_RELATIVE = ['packages', 'concerto-core', 'connector', 'mcp-stdio-proxy.mjs']
const RENDERER_RELATIVE = ['dist', 'renderer']

/**
 * @param {object} input
 * @param {boolean} input.isPackaged `app.isPackaged`
 * @param {string} input.appPath `app.getAppPath()`（打包态为 .../resources/app.asar）
 * @param {string} input.resourcesPath `process.resourcesPath`（打包态为 .../resources）
 * @param {string} [input.baseDir] 开发态仓库根（默认由本文件位置推导）
 */
export function resolveDesktopPaths({ isPackaged = false, appPath = '', resourcesPath = '', baseDir = '' } = {}) {
  const repoRoot = baseDir ? resolve(baseDir) : resolve(import.meta.dirname, '..')
  const asarRoot = isPackaged
    ? (appPath ? resolve(appPath) : join(resolve(resourcesPath || join(repoRoot, 'resources')), 'app.asar'))
    : repoRoot
  const unpackedRoot = isPackaged
    ? join(resolve(resourcesPath || join(asarRoot, '..')), 'app.asar.unpacked')
    : repoRoot
  return {
    isPackaged,
    repoRoot,
    asarRoot,
    unpackedRoot,
    rendererDir: join(asarRoot, ...RENDERER_RELATIVE),
    // 外部进程（各桌面端）必须拿到真实磁盘路径，不能是 asar 内部路径。
    proxyPath: join(unpackedRoot, ...PROXY_RELATIVE),
    proxyRelativePath: PROXY_RELATIVE.join('/'),
  }
}

/** 从 electron 的 `app` 对象生成路径表（main.mjs 唯一调用点）。 */
export function pathsFromApp(app) {
  return resolveDesktopPaths({
    isPackaged: app?.isPackaged === true,
    appPath: typeof app?.getAppPath === 'function' ? app.getAppPath() : '',
    resourcesPath: typeof process !== 'undefined' ? process.resourcesPath ?? '' : '',
  })
}
