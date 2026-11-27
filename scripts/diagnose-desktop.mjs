#!/usr/bin/env node
/**
 * 本机 7+2 端联调只读体检（Phase 5）。
 *
 * 严格只读：不写任何配置、不创建任何目录、不移动窗口、不碰键盘/剪贴板。
 * 唯一会拉起进程的动作是可选 `--probe` 的 Win32 桥梁 ping / 空闲时长读取（一次性 PowerShell 助手，用完即弃）。
 *
 * 用法：
 *   npm run diagnose:desktop             # Markdown 报告
 *   npm run diagnose:desktop -- --json   # 机器可读 JSON
 *   node scripts/diagnose-desktop.mjs --probe --refresh
 *   node scripts/diagnose-desktop.mjs --home <tmp> --state-dir <tmp> --platform linux  # 离线隔离自检
 */
import os from 'node:os'
import { resolve } from 'node:path'
import { buildAgentCatalog } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { loadCustomAgentManifests, mergeAgentCatalog, skillTargetsFromCatalog } from '../packages/concerto-core/desktop/agent_manifest.mjs'
import { discoverDesktopAgents, invalidateDiscoveryCache } from '../packages/concerto-core/desktop/discovery.mjs'
import { createGlobalRegistry } from '../packages/concerto-core/desktop/global_registry.mjs'
import { createSkillJunctions } from '../packages/concerto-core/desktop/skill_junction.mjs'
import { createWin32Bridge } from '../packages/concerto-core/desktop/win32_bridge.mjs'
import { buildDesktopDiagnostics, renderDiagnosticsMarkdown } from '../packages/concerto-core/desktop/diagnostics.mjs'

function parseArgs(argv = []) {
  const out = { json: false, probe: false, refresh: false, platform: '', home: '', stateDir: '', bridge: true }
  const list = argv.map(String)
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index]
    const take = (name) => {
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
      const next = list[index + 1]
      if (typeof next === 'string' && !next.startsWith('--')) {
        index += 1
        return next
      }
      return ''
    }
    if (arg === '--json') out.json = true
    else if (arg === '--probe') out.probe = true
    else if (arg === '--refresh') out.refresh = true
    else if (arg === '--no-bridge') out.bridge = false
    else if (arg === '--platform' || arg.startsWith('--platform=')) out.platform = take('--platform')
    else if (arg === '--home' || arg.startsWith('--home=')) out.home = take('--home')
    else if (arg === '--state-dir' || arg.startsWith('--state-dir=')) out.stateDir = take('--state-dir')
  }
  return out
}

/**
 * @param {object} args
 * @param {object} [deps] 测试注入（fs / execCommand / platform / now）
 */
export async function runDiagnostics(args = {}, deps = {}) {
  const platform = args.platform || deps.platform || process.platform
  const homeDir = args.home ? resolve(args.home) : (deps.homeDir ?? os.homedir())
  const stateDir = args.stateDir ? resolve(args.stateDir) : (deps.stateDir ?? resolve(homeDir, '.concerto'))

  const builtin = buildAgentCatalog()
  const manifests = deps.agentManifests ?? loadCustomAgentManifests(stateDir, {
    ...(deps.fs ? { fs: deps.fs } : {}),
    builtinIds: builtin.map((agent) => agent.id),
  })
  const catalog = mergeAgentCatalog(builtin, manifests.agents ?? [])

  // 只读 registry：绝不 mkdir，绝不在用户 ~/.concerto 下新建任何路径。
  const registry = createGlobalRegistry({ stateDir, readOnly: true })
  const junctions = createSkillJunctions({
    registry,
    homeDir,
    platform,
    targets: deps.skillTargets ?? skillTargetsFromCatalog(catalog),
    ...(deps.fs ? { fs: deps.fs } : {}),
    ...(deps.exec ? { exec: deps.exec } : {}),
  })

  if (args.refresh) invalidateDiscoveryCache()
  const discovery = deps.discovery ?? discoverDesktopAgents({
    homeDir,
    platform,
    catalog,
    forceRefresh: args.refresh === true || Boolean(deps.discovery),
    ...(deps.execCommand ? { execCommand: deps.execCommand } : {}),
    ...(deps.fileExists ? { fileExists: deps.fileExists } : {}),
    ...(deps.readText ? { readText: deps.readText } : {}),
  })

  let junctionStatus = []
  try { junctionStatus = junctions.status() } catch { /* 目录不可读时如实降级为空映射 */ }

  const snapshot = (() => {
    try { return registry.snapshot() } catch { return null }
  })()

  let bridge = null
  let bridgeProbe = null
  let userIdleMs = null
  // 构造桥梁对象本身不会拉起助手进程（transport 懒启动）；只有 --probe 才真正 ping。
  const wantBridge = deps.bridge ?? (args.bridge !== false)
  if (wantBridge) {
    bridge = deps.bridge ?? createWin32Bridge({
      platform,
      ...(deps.bridgeTransport ? { transport: deps.bridgeTransport } : {}),
      ...(deps.bridgeExec ? { exec: deps.bridgeExec } : {}),
      logger: { warn: () => {} },
    })
    try {
      const caps = bridge.capabilities?.() ?? null
      if (args.probe && caps?.supported) {
        bridgeProbe = await bridge.ping()
        const idle = await bridge.getUserIdleMs()
        if (idle?.ok) userIdleMs = Number(idle.idleMs)
      }
    } catch (error) {
      bridgeProbe = { ok: false, detail: String(error?.message || error) }
    }
  }

  const report = buildDesktopDiagnostics({
    discovery,
    catalog,
    junctionStatus,
    bridgeCapabilities: bridge?.capabilities?.() ?? null,
    bridgeProbe,
    userIdleMs,
    global: snapshot
      ? {
          stateDir,
          categories: snapshot.categories?.length ?? 0,
          skillCount: snapshot.skills?.length ?? 0,
          mcpServers: snapshot.mcp?.servers?.length ?? 0,
          secrets: typeof snapshot.mcp?.secrets === 'number' ? snapshot.mcp.secrets : (snapshot.mcp?.secrets?.count ?? 0),
          secretsMode: snapshot.mcp?.secretsMode ?? null,
          corrupt: registry.corruptFlags(),
        }
      : null,
  })
  report.manifests = {
    dir: manifests.dir ?? '',
    custom: (manifests.agents ?? []).length,
    errors: manifests.errors ?? [],
  }
  if (!deps.bridge) {
    try { bridge?.dispose?.() } catch { /* 一次性助手进程，回收失败不阻塞报告 */ }
  }
  return report
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const report = await runDiagnostics(args)
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(renderDiagnosticsMarkdown(report))
  }
  // 只读脚本：无论就绪度如何都以 0 退出，交给上层审计判断。
  process.exitCode = 0
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).endsWith('diagnose-desktop.mjs')
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`diagnose-desktop failed: ${error?.stack || error}\n`)
    process.exitCode = 1
  })
}
