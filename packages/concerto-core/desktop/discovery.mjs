/**
 * 本机桌面端只读扫描器（Phase 2）。
 *
 * 只做三件事，全部零副作用、绝不拉起目标软件：
 * 1. 安装态：PATH、常见安装目录与 Windows 应用注册记录；
 * 2. 运行态：Windows 内置桌面端匹配可执行文件路径或应用 ID，自定义端沿用进程名探测；
 * 3. MCP 配置态：展开 `~` / `%APPDATA%` / `%USERPROFILE%` 后判断配置文件是否存在、是否已含 concerto 条目。
 *
 * 所有外部依赖（homeDir / env / platform / execCommand / fileExists / readText）都可注入，
 * 单测因此可以完全离线；任何单端异常只落在该端记录的 `error` 上，不影响整次扫描。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { buildAgentCatalog } from './agent_catalog.mjs'

export const DISCOVERY_CACHE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 2500

const jsonish = (value) => JSON.parse(JSON.stringify(value))

function defaultExec(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: Math.min(Number(options.timeoutMs) || PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
    windowsHide: true,
  })
  return {
    ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message ?? result.error) : '',
  }
}

/** 展开 `~`、`%APPDATA%`、`$HOME` 等写法；未知变量保持原样，便于 UI 如实展示坏路径。 */
export function expandConfigPath(rawPath, { homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  let out = rawPath.trim()
  if (out === '~') out = homeDir
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = join(homeDir, out.slice(2))
  out = out.replace(/%([^%]+)%/g, (whole, name) => {
    const value = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()]
    return typeof value === 'string' && value ? value : whole
  })
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, bare) => {
    const value = env[braced ?? bare]
    return typeof value === 'string' && value ? value : whole
  })
  return out
}

function candidateBinNames(agent) {
  const names = new Set()
  for (const processName of agent.processNames ?? []) {
    const base = String(processName).replace(/\.exe$/i, '').trim()
    if (base) names.add(base)
  }
  names.add(agent.id)
  return [...names]
}

function installDirCandidates(agent, { platform, env, homeDir }) {
  const labels = new Set([agent.name, agent.id, ...candidateBinNames(agent)])
  const dirs = []
  // Phase 5：目录里显式声明的安装位置（含 `~` / `%VAR%` 写法）优先，覆盖国产端常见的非标准路径。
  for (const hint of agent.installHints ?? []) {
    const expanded = expandConfigPath(hint, { homeDir, env })
    if (expanded) dirs.push(expanded)
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(homeDir, 'AppData', 'Local')
    const appData = env.APPDATA ?? join(homeDir, 'AppData', 'Roaming')
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    for (const label of labels) {
      dirs.push(join(localAppData, 'Programs', label))
      dirs.push(join(localAppData, label))
      dirs.push(join(programFiles, label))
      dirs.push(join(programFilesX86, label))
      dirs.push(join(appData, label))
    }
  } else if (platform === 'darwin') {
    for (const label of labels) {
      dirs.push(`/Applications/${label}.app`)
      dirs.push(join(homeDir, 'Applications', `${label}.app`))
    }
  } else {
    for (const label of labels) dirs.push(`/usr/local/bin/${label}`, `/usr/bin/${label}`)
  }
  return dirs
}

const CMD_SHIM_RE = /\.(cmd|bat)$/i
const EXE_RE = /\.exe$/i

function processExeNames(agent) {
  const names = new Set()
  for (const raw of agent?.processNames ?? []) {
    const base = String(raw).trim().toLowerCase().replace(/\.exe$/i, '')
    if (base) names.add(`${base}.exe`)
  }
  return names
}

function safeIsDir(target, isDirectory) {
  try { return Boolean(isDirectory(target)) } catch { return false }
}

function safeListDir(target, readDir) {
  try { return readDir(target).map((name) => String(name)) } catch { return [] }
}

function findGuiExeInDir(dir, wanted, { isDirectory, readDir, depth }) {
  const entries = safeListDir(dir, readDir)
  for (const name of entries) {
    if (wanted.has(name.toLowerCase())) return join(dir, name)
  }
  if (depth <= 0) return ''
  for (const name of entries) {
    const full = join(dir, name)
    if (!safeIsDir(full, isDirectory)) continue
    const hit = findGuiExeInDir(full, wanted, { isDirectory, readDir, depth: depth - 1 })
    if (hit) return hit
  }
  return ''
}

/**
 * 把「目录」或「`.cmd` / `.bat` 包装脚本」解析成真正的 GUI `.exe`。
 *
 * 背景：`where dsh` 命中的是 `...\cli\bin\dsh.cmd`，点「启动并贴合」若直接 spawn `.cmd`
 * 会拉起 CLI 包装器而非桌面 GUI 进程。这里按目录声明的 `processNames` 在安装目录及其上级
 * 根目录查找真实 `.exe`（如 `DeepSeek Harness.exe`、`Doubao.exe`）；找不到就返回空串，
 * 由调用方诚实报错，绝不盲目 spawn 目录或 `.cmd`。
 */
export function resolveGuiExecutable(candidate, agent, {
  platform = 'win32',
  isDirectory = (target) => {
    try { return statSync(target).isDirectory() } catch { return false }
  },
  readDir = (target) => readdirSync(target),
  maxParentLevels = 6,
} = {}) {
  const path = typeof candidate === 'string' ? candidate.trim() : ''
  if (!path) return ''
  if (platform !== 'win32') return path
  const wanted = processExeNames(agent)
  if (wanted.size === 0) return ''
  const asDir = safeIsDir(path, isDirectory)
  const asShim = CMD_SHIM_RE.test(path)
  if (!asDir && !asShim) return EXE_RE.test(path) ? path : ''
  let dir = asDir ? path : dirname(path)
  const maxLevels = asDir ? 1 : maxParentLevels
  for (let level = 0; level <= maxLevels; level += 1) {
    const hit = findGuiExeInDir(dir, wanted, {
      isDirectory,
      readDir,
      depth: level === 0 ? 1 : 0,
    })
    if (hit) return hit
    const parent = dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return ''
}

function parseProcessList(stdout, platform) {
  const rows = []
  if (platform === 'win32') {
    for (const line of String(stdout).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const cells = trimmed.split('","').map((cell) => cell.replace(/^"|"$/g, ''))
      const name = cells[0]
      const pid = Number.parseInt(cells[1], 10)
      if (name && Number.isInteger(pid)) rows.push({ name, pid })
    }
    return rows
  }
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    const name = match[2].trim().split('/').pop()
    if (name) rows.push({ name, pid })
  }
  return rows
}

function mcpConfigStatus(agent, { fileExists, readText, homeDir, env }) {
  const rawPaths = Array.isArray(agent.mcpConfigPaths) ? agent.mcpConfigPaths : []
  if (agent.capabilities?.mcp !== true) {
    const first = rawPaths.length > 0 ? expandConfigPath(rawPaths[0], { homeDir, env }) : ''
    return { mcpConfigPath: first, mcpConfigExists: first ? fileExists(first) : false, mcpStatus: 'unsupported' }
  }
  // 应用内配置型（豆包工作端等）：MCP 是真的，但本机没有可读写的明文配置，不能谎报 unsupported。
  if (agent.mcpConfigMode === 'app_managed' || rawPaths.length === 0) {
    return { mcpConfigPath: '', mcpConfigExists: false, mcpStatus: 'app_managed' }
  }
  // 一个端可能有多个候选配置位置（如华为码道 CodeArts 的 %APPDATA% 与 ~/.madao）：
  // 优先取真实存在的那份，不存在时如实回报第一候选，便于 UI 提示「可安全接入」。
  const expanded = rawPaths.map((rawPath) => expandConfigPath(rawPath, { homeDir, env })).filter(Boolean)
  if (expanded.length === 0) return { mcpConfigPath: '', mcpConfigExists: false, mcpStatus: 'app_managed' }
  const configPath = expanded.find((candidate) => fileExists(candidate)) ?? expanded[0]
  if (!fileExists(configPath)) return { mcpConfigPath: configPath, mcpConfigExists: false, mcpStatus: 'not_configured' }
  let text
  try {
    text = readText(configPath)
  } catch {
    return { mcpConfigPath: configPath, mcpConfigExists: true, mcpStatus: 'invalid_config' }
  }
  try {
    if (/\.toml$/i.test(configPath)) {
      const configured = /^\s*\[mcp_servers\.concerto\]\s*$/m.test(text)
      return { mcpConfigPath: configPath, mcpConfigExists: true, mcpStatus: configured ? 'configured' : 'not_configured' }
    }
    const parsed = JSON.parse(text)
    const configured = Boolean(parsed && typeof parsed === 'object' && parsed.mcpServers && parsed.mcpServers.concerto)
    return { mcpConfigPath: configPath, mcpConfigExists: true, mcpStatus: configured ? 'configured' : 'not_configured' }
  } catch {
    return { mcpConfigPath: configPath, mcpConfigExists: true, mcpStatus: 'invalid_config' }
  }
}

function probeWindowsApp(appId, execCommand) {
  const script = `
$appId = '${appId.replaceAll("'", "''")}'
$family = ($appId -split '!')[0]
$packageName, $publisher = $family -split '_', 2
$package = Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue | Where-Object PackageFamilyName -eq $family
$desktop = @(Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -like "*\\WindowsApps\\$($packageName)_*_$publisher\\app\\*.exe"
})
$installed = [bool]$package -or $desktop.Count -gt 0 -or ($appId -in (Get-StartApps).AppID)
$pids = @($desktop | Where-Object MainWindowHandle -ne 0 | Select-Object -ExpandProperty Id)
@{ installed = $installed; pids = $pids } | ConvertTo-Json -Compress
`
  const probe = execCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: PROBE_TIMEOUT_MS })
  if (!probe?.ok || !probe.stdout.trim()) return { installed: false, pids: [] }
  return JSON.parse(probe.stdout)
}

const windowsPathKey = (file) => file ? win32.normalize(file).toLowerCase() : ''

function probeWindowsDesktop(execCommand) {
  const script = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$shell = New-Object -ComObject WScript.Shell',
    "$startMenus = @([Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu'))",
    "$shortcuts = @(Get-ChildItem -LiteralPath $startMenus -Filter *.lnk -File -Recurse -ErrorAction SilentlyContinue | ForEach-Object {",
    '  $shell.CreateShortcut($_.FullName).TargetPath',
    '})',
    "$uninstallRoots = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    '$registered = @(Get-ItemProperty -Path $uninstallRoots -ErrorAction SilentlyContinue | ForEach-Object {',
    '  if ($_.DisplayIcon) { [Environment]::ExpandEnvironmentVariables(($_.DisplayIcon -replace \x27,\\s*-?\\d+$\x27, \x27\x27).Trim().Trim(\x27"\x27)) }',
    '})',
    '$windows = @(Get-Process | Where-Object MainWindowHandle -ne 0 | ForEach-Object {',
    '  if ($_.Path) { @{ pid = $_.Id; path = $_.Path } }',
    '})',
    '@{ candidates = @($shortcuts + $registered); windows = $windows } | ConvertTo-Json -Compress',
  ].join('\n')
  const probe = execCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: PROBE_TIMEOUT_MS })
  if (!probe?.ok || !probe.stdout?.trim()) return { candidates: [], windows: [] }
  try {
    const { candidates = [], windows = [] } = JSON.parse(probe.stdout)
    return { candidates, windows }
  } catch {
    return { candidates: [], windows: [] }
  }
}

function findWindowsDesktopExecutable(agent, exeHint, deps) {
  const names = agent.processNames.filter((name) => EXE_RE.test(name))
  const matches = (file) => names.some((name) => name.toLowerCase() === win32.basename(file).toLowerCase())
  // Directory hints identify the actual desktop install, including binaries whose names
  // are shared with a CLI. A Start Menu shortcut also covers non-default install drives.
  for (const dir of installDirCandidates(agent, deps)) {
    for (const name of names) {
      const file = win32.join(dir, name)
      if (deps.fileExists(file) && !safeIsDir(file, deps.isDirectory)) return file
    }
  }
  const registered = deps.windowsDesktop.candidates.find((file) => (
    typeof file === 'string' && win32.isAbsolute(file) && matches(file) && deps.fileExists(file) && !safeIsDir(file, deps.isDirectory)
  ))
  if (registered) return win32.normalize(registered)
  // A bundled CLI shim can point to its desktop package, as in DeepSeek Harness.
  // Resolve only distinct GUI binary names, since OpenCode shares its CLI's name.
  if (!CMD_SHIM_RE.test(exeHint)) return ''
  const desktopNames = names.filter((name) => name.replace(EXE_RE, '').toLowerCase() !== agent.id)
  const guessed = resolveGuiExecutable(exeHint, { processNames: desktopNames }, deps)
  return guessed && deps.fileExists(guessed) ? guessed : ''
}

function probeOne(agent, deps) {
  const { platform, execCommand, fileExists, homeDir, env, processes, processError } = deps

  const whereCommand = platform === 'win32' ? 'where' : 'which'
  let executablePath = ''
  for (const name of candidateBinNames(agent)) {
    const probe = execCommand(whereCommand, [name], { timeoutMs: PROBE_TIMEOUT_MS })
    const firstLine = String(probe?.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    if (probe?.ok && firstLine) {
      executablePath = firstLine
      break
    }
  }
  if (!executablePath) {
    executablePath = installDirCandidates(agent, { platform, env, homeDir }).find((dir) => fileExists(dir)) ?? ''
  }

  const windowsApp = agent.windowsAppId
    ? (platform === 'win32' ? probeWindowsApp(agent.windowsAppId, execCommand) : { installed: false, pids: [] })
    : null
  const nativeExecutable = platform === 'win32' && agent.nativeEmbedding && !windowsApp
  const launchPath = nativeExecutable
    ? findWindowsDesktopExecutable(agent, executablePath, deps)
    : resolveGuiExecutable(executablePath, agent, deps)
  const wanted = new Set(candidateBinNames(agent).map((name) => name.toLowerCase()))
  let pids = windowsApp?.pids
  if (nativeExecutable) {
    const launchKey = windowsPathKey(launchPath)
    pids = launchKey
      ? deps.windowsDesktop.windows.filter((item) => windowsPathKey(item.path) === launchKey).map((item) => item.pid)
      : []
  }
  pids ??= processes
    .filter((item) => wanted.has(String(item.name).replace(/\.exe$/i, '').toLowerCase()))
    .map((item) => item.pid)
  pids.sort((a, b) => a - b)

  return {
    installed: Boolean(executablePath || launchPath || windowsApp?.installed),
    executablePath: executablePath || launchPath || null,
    launchPath: windowsApp ? null : (launchPath || null),
    launchable: windowsApp ? windowsApp.installed : Boolean(launchPath),
    ...(windowsApp ? { windowsAppInstalled: windowsApp.installed } : {}),
    running: pids.length > 0,
    pids,
    ...mcpConfigStatus(agent, { fileExists, readText: deps.readText, homeDir, env }),
    ...(processError ? { processProbeError: processError } : {}),
  }
}

let cache = null
let cacheAt = 0

/** 清空模块缓存（测试与「强制重扫」共用）。 */
export function invalidateDiscoveryCache() {
  cache = null
  cacheAt = 0
}

/**
 * 扫描本机桌面端。
 *
 * @param {object} [options]
 * @param {string} [options.homeDir] 家目录（测试注入临时目录）
 * @param {Record<string,string>} [options.env] 环境变量表
 * @param {string} [options.platform] `win32` | `darwin` | `linux`
 * @param {(command:string,args:string[],options?:object)=>{ok:boolean,stdout:string,stderr:string,error?:string}} [options.execCommand]
 * @param {(path:string)=>boolean} [options.fileExists]
 * @param {(path:string)=>string} [options.readText]
 * @param {boolean} [options.forceRefresh] 忽略 15s 缓存
 * @param {number} [options.cacheTtlMs]
 * @param {() => number} [options.now]
 * @param {Array<object>} [options.catalog] 端目录（可注入含自定义 Manifest 的合并目录）
 */
export function discoverDesktopAgents(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const ttl = Number.isFinite(options.cacheTtlMs) ? Number(options.cacheTtlMs) : DISCOVERY_CACHE_TTL_MS
  const bypassCache = options.forceRefresh === true || options.homeDir !== undefined || options.execCommand !== undefined
  if (!bypassCache && cache && now() - cacheAt < ttl) return jsonish(cache)
  const catalog = Array.isArray(options.catalog) && options.catalog.length > 0 ? options.catalog : buildAgentCatalog()

  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? os.homedir()
  const execCommand = typeof options.execCommand === 'function' ? options.execCommand : defaultExec
  const fileExists = typeof options.fileExists === 'function' ? options.fileExists : (path) => existsSync(path)
  const readText = typeof options.readText === 'function' ? options.readText : (path) => readFileSync(path, 'utf8')
  const isDirectory = typeof options.isDirectory === 'function' ? options.isDirectory : (path) => {
    try { return statSync(path).isDirectory() } catch { return false }
  }
  const readDir = typeof options.readDir === 'function' ? options.readDir : (path) => readdirSync(path)

  const processProbe = platform === 'win32'
    ? execCommand('tasklist', ['/FO', 'CSV', '/NH'], { timeoutMs: PROBE_TIMEOUT_MS })
    : execCommand('ps', ['-A', '-o', 'pid=,comm='], { timeoutMs: PROBE_TIMEOUT_MS })
  const processError = processProbe?.ok ? '' : String(processProbe?.error || processProbe?.stderr || 'process list unavailable')
  const processes = processProbe?.ok ? parseProcessList(processProbe.stdout, platform) : []

  const windowsDesktop = platform === 'win32' && catalog.some((agent) => agent.nativeEmbedding && !agent.windowsAppId)
    ? probeWindowsDesktop(execCommand)
    : null
  const deps = { platform, execCommand, fileExists, readText, homeDir, env, processes, processError, isDirectory, readDir, windowsDesktop }
  const agents = []
  const errors = []
  for (const agent of catalog) {
    try {
      agents.push({ id: agent.id, name: agent.name, shortBadge: agent.shortBadge, tier: agent.tier, category: agent.category, source: agent.source ?? 'builtin', dispatchable: agent.dispatchable !== false, capabilities: agent.capabilities, ...probeOne(agent, deps) })
    } catch (error) {
      const detail = String(error?.message || error)
      errors.push({ agentId: agent.id, detail })
      agents.push({
        id: agent.id, name: agent.name, shortBadge: agent.shortBadge, tier: agent.tier, category: agent.category, source: agent.source ?? 'builtin', dispatchable: agent.dispatchable !== false, capabilities: agent.capabilities,
        installed: false, executablePath: null, running: false, pids: [], mcpConfigPath: '', mcpConfigExists: false, mcpStatus: agent.capabilities?.mcp ? 'not_configured' : 'unsupported', error: detail,
      })
    }
  }

  const result = {
    ok: true,
    scannedAt: new Date(now()).toISOString(),
    platform,
    agents,
    installedCount: agents.filter((agent, index) => (
      platform === 'win32' && catalog[index].nativeEmbedding ? agent.launchable === true : agent.installed
    )).length,
    runningCount: agents.filter((agent) => agent.running).length,
    mcpConfiguredCount: agents.filter((agent) => agent.mcpStatus === 'configured').length,
    ...(processError ? { processProbeError: processError } : {}),
    errors,
  }
  cache = result
  cacheAt = now()
  return jsonish(result)
}
