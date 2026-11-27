#!/usr/bin/env node
/**
 * Electron 打包入口与离线配置校验（Phase 5）。
 *
 * - `--check`：纯离线校验 `electron-builder.yml` + `package.json` 契约（不联网、不下载、不写盘）；
 * - `--dir`  ：托底调用本机已安装的 electron-builder 输出解包目录（release/win-unpacked）；
 * - `--win`  ：托底调用 electron-builder 输出 NSIS + Portable 安装包。
 *
 * 仓库红线是「零外部原生编译依赖」：electron-builder 只作为可选的开发期工具，
 * 未安装时脚本给出明确指引并以退出码 2 结束，绝不自动联网安装。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeIcon } from './make-icon.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CONFIG_PATH = join(REPO_ROOT, 'electron-builder.yml')
const PACKAGE_PATH = join(REPO_ROOT, 'package.json')
const PROXY_ENTRY = 'packages/concerto-core/connector/mcp-stdio-proxy.mjs'

function coerceValue(raw) {
  const value = String(raw).trim()
  if (value === '') return ''
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number(value)
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1)
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1)
  return value
}

/** 极简 YAML 子集解析：仅支持本仓库 `electron-builder.yml` 用到的嵌套 map / 标量 list。 */
export function parseBuilderYaml(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  const indentOf = (line) => line.match(/^ */)[0].length
  let cursor = 0

  const parseBlock = (indent) => {
    if (cursor >= lines.length) return {}
    const head = lines[cursor].trim()
    if (head.startsWith('- ')) {
      const list = []
      while (cursor < lines.length && indentOf(lines[cursor]) === indent && lines[cursor].trim().startsWith('- ')) {
        list.push(coerceValue(lines[cursor].trim().slice(2)))
        cursor += 1
      }
      return list
    }
    const node = {}
    while (cursor < lines.length && indentOf(lines[cursor]) === indent) {
      const line = lines[cursor].trim()
      const match = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/)
      if (!match) throw new Error(`无法解析的配置行：${lines[cursor]}`)
      const [, key, rest] = match
      cursor += 1
      if (rest !== '') {
        node[key] = coerceValue(rest)
        continue
      }
      if (cursor < lines.length && indentOf(lines[cursor]) > indent) {
        node[key] = parseBlock(indentOf(lines[cursor]))
      } else {
        node[key] = {}
      }
    }
    return node
  }

  if (lines.length === 0) return {}
  return parseBlock(indentOf(lines[0]))
}

export function loadPackInputs({ configPath = CONFIG_PATH, packagePath = PACKAGE_PATH } = {}) {
  const config = parseBuilderYaml(readFileSync(configPath, 'utf8'))
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  return { config, pkg }
}

const REQUIRED_INCLUDE = ['electron/**/*', 'dist/renderer/**/*', 'packages/concerto-core/**/*', 'package.json']
const REQUIRED_EXCLUDE = ['test/**', 'docs/**', '.aoci/**', '.git/**', 'assets/screenshots/**']

/**
 * 校验打包契约（离线、纯函数）。
 * @returns {{ok:boolean, problems:string[], summary:object}}
 */
export function validatePackConfig({ config, pkg, iconExists = null } = {}) {
  const problems = []
  const cfg = config ?? {}
  const manifest = pkg ?? {}
  const files = Array.isArray(cfg.files) ? cfg.files.map(String) : []
  const includes = files.filter((entry) => !entry.startsWith('!'))
  const excludes = files.filter((entry) => entry.startsWith('!')).map((entry) => entry.slice(1))

  if (!cfg.appId || !/^[a-z0-9]+(\.[a-z0-9]+)+$/i.test(String(cfg.appId))) {
    problems.push('appId 缺失或格式不合法（需反向域名）')
  }
  if (!cfg.productName) problems.push('productName 缺失')
  if (cfg.asar !== true) problems.push('asar 必须为 true（打包后仍要读 renderer 与 core）')

  for (const pattern of REQUIRED_INCLUDE) {
    if (!includes.includes(pattern)) problems.push(`files 白名单缺少 ${pattern}`)
  }
  for (const pattern of REQUIRED_EXCLUDE) {
    if (!excludes.includes(pattern)) problems.push(`files 黑名单缺少 !${pattern}`)
  }

  const unpack = Array.isArray(cfg.asarUnpack) ? cfg.asarUnpack.map(String) : []
  if (!unpack.includes(PROXY_ENTRY)) {
    problems.push(`asarUnpack 必须解包 ${PROXY_ENTRY}：外部桌面端用系统 node 启动它，asar 内部路径不可见`)
  }

  const winTargets = Array.isArray(cfg.win?.target) ? cfg.win.target.map(String) : []
  for (const target of ['nsis', 'portable']) {
    if (!winTargets.includes(target)) problems.push(`win.target 缺少 ${target}`)
  }
  if (!cfg.nsis || typeof cfg.nsis !== 'object' || Array.isArray(cfg.nsis)) problems.push('缺少 nsis 段（安装器行为未声明）')
  if (!cfg.portable || typeof cfg.portable !== 'object' || Array.isArray(cfg.portable)) problems.push('缺少 portable 段（便携版未声明）')
  const icon = typeof cfg.win?.icon === 'string' ? cfg.win.icon : ''
  if (!icon) problems.push('win.icon 缺失（安装包会退回 Electron 默认图标）')
  else if (iconExists === false) problems.push(`win.icon 指向的 ${icon} 不存在（先运行 npm run icon:build）`)

  if (manifest.main !== 'electron/main.mjs') problems.push('package.json main 必须指向 electron/main.mjs')
  for (const script of ['pack:dir', 'dist:win', 'pack:check', 'diagnose:desktop']) {
    if (!manifest.scripts?.[script]) problems.push(`package.json scripts 缺少 ${script}`)
  }

  return {
    ok: problems.length === 0,
    problems,
    summary: {
      appId: cfg.appId ?? null,
      productName: cfg.productName ?? null,
      asar: cfg.asar === true,
      image: icon || null,
      includes,
      excludes,
      asarUnpack: unpack,
      winTargets,
      scripts: {
        'pack:check': manifest.scripts?.['pack:check'] ?? null,
        'pack:dir': manifest.scripts?.['pack:dir'] ?? null,
        'dist:win': manifest.scripts?.['dist:win'] ?? null,
      },
    },
  }
}

function findBuilderBinary() {
  const bin = process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
  const local = join(REPO_ROOT, 'node_modules', '.bin', bin)
  if (existsSync(local)) return { command: local, prefix: [], shell: process.platform === 'win32' }
  const cli = join(REPO_ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
  if (existsSync(cli)) return { command: process.execPath, prefix: [cli], shell: false }
  return null
}

function runBuilder(mode) {
  // 图标是纯 Node 现场生成的构建资源（不进仓库），缺了就先生成，避免 electron-builder 因缺图失败。
  const iconPath = join(REPO_ROOT, 'build', 'icon.png')
  if (!existsSync(iconPath)) {
    try {
      writeIcon(iconPath)
      process.stdout.write(`[pack] 已生成 ${iconPath}\n`)
    } catch (error) {
      process.stderr.write(`[pack] 图标生成失败：${error?.message || error}\n`)
    }
  }
  const found = findBuilderBinary()
  if (!found) {
    process.stderr.write([
      'electron-builder 未安装，已跳过实际打包（仓库默认零外部二进制依赖）。',
      '需要生成安装包时，请择机执行一次：npm i -D electron-builder',
      '然后重试：npm run pack:dir  或  npm run dist:win',
      '',
    ].join('\n'))
    process.exitCode = 2
    return
  }
  const args = mode === 'dir' ? ['--dir'] : ['--win', 'nsis', 'portable']
  const result = spawnSync(found.command, [...found.prefix, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: found.shell,
  })
  process.exitCode = result.status ?? 1
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--dir')) return runBuilder('dir')
  if (argv.includes('--win')) return runBuilder('win')
  const { config, pkg } = loadPackInputs()
  const icon = typeof config.win?.icon === 'string' ? config.win.icon : ''
  const result = validatePackConfig({
    config,
    pkg,
    iconExists: icon ? existsSync(join(REPO_ROOT, icon)) : null,
  })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (!result.ok) process.exitCode = 1
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).endsWith('pack-desktop.mjs')
if (invokedDirectly) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`pack-desktop failed: ${error?.stack || error}\n`)
    process.exitCode = 1
  }
}
