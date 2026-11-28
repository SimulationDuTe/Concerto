/**
 * 本机桌面端只读扫描器（Phase 2）。
 *
 * 只做三件事，全部零副作用、绝不拉起目标软件：
 * 1. 安装态：PATH 探测（Windows `where` / POSIX `which`）+ 常见安装目录；
 * 2. 运行态：一次性进程快照（`tasklist` / `ps`）后与目录里的 processNames 大小写无关匹配；
 * 3. MCP 配置态：展开 `~` / `%APPDATA%` / `%USERPROFILE%` 后判断配置文件是否存在、是否已含 concerto 条目。
 *
 * 所有外部依赖（homeDir / env / platform / execCommand / fileExists / readText）都可注入，
 * 单测因此可以完全离线；任何单端异常只落在该端记录的 `error` 上，不影响整次扫描。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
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

  const wanted = new Set(candidateBinNames(agent).map((name) => name.toLowerCase()))
  const pids = processes
    .filter((item) => wanted.has(String(item.name).replace(/\.exe$/i, '').toLowerCase()))
    .map((item) => item.pid)
    .sort((a, b) => a - b)

  return {
    installed: Boolean(executablePath),
    executablePath: executablePath || null,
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
 * 扫描本机 7+2 桌面端。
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
 * @param {Array<object>} [options.catalog] 端目录（默认内置 7+2；可注入含自定义 Manifest 的合并目录）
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

  const processProbe = platform === 'win32'
    ? execCommand('tasklist', ['/FO', 'CSV', '/NH'], { timeoutMs: PROBE_TIMEOUT_MS })
    : execCommand('ps', ['-A', '-o', 'pid=,comm='], { timeoutMs: PROBE_TIMEOUT_MS })
  const processError = processProbe?.ok ? '' : String(processProbe?.error || processProbe?.stderr || 'process list unavailable')
  const processes = processProbe?.ok ? parseProcessList(processProbe.stdout, platform) : []

  const deps = { platform, execCommand, fileExists, readText, homeDir, env, processes, processError }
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
    installedCount: agents.filter((agent) => agent.installed).length,
    runningCount: agents.filter((agent) => agent.running).length,
    mcpConfiguredCount: agents.filter((agent) => agent.mcpStatus === 'configured').length,
    ...(processError ? { processProbeError: processError } : {}),
    errors,
  }
  cache = result
  cacheAt = now()
  return jsonish(result)
}
