import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEdits, modify, parse } from 'jsonc-parser'
import { resolveMcpBridgeRuntime } from '../connector/mcp-bridge.mjs'

const AGENT_ID = 'opencode'
const ENTRY_PATH = ['mcp', 'servers', 'concerto_collaboration']
const failure = (code, detail) => ({ ok: false, code, detail })

function writeAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function createNativeMcpLinks({ stateDir, homeDir = homedir(), env = process.env }) {
  const credentialFile = join(stateDir, 'desktop', 'native-opencode.json')
  const pluginDirectory = join(stateDir, 'desktop', 'opencode-project-delivery')
  const pluginPackage = pathToFileURL(pluginDirectory).href
  const configDir = join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'opencode')
  const jsoncPath = join(configDir, 'opencode.jsonc')
  const jsonPath = join(configDir, 'opencode.json')
  const configPaths = () => [jsoncPath, jsonPath].filter(existsSync)
  const seen = new Map()

  function readDocument(path) {
    const source = existsSync(path) ? readFileSync(path, 'utf8') : '{}\n'
    const errors = []
    const config = parse(source, errors, { allowTrailingComma: true })
    if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`OpenCode 配置无法解析，未写入 ${path}`)
    }
    const mcp = config.mcp
    const servers = mcp?.servers
    if ((mcp !== undefined && (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)))
      || (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers)))) {
      throw new Error(`OpenCode 的 MCP 配置结构无效，未写入 ${path}`)
    }
    const plugins = config.plugins ?? []
    if (!Array.isArray(plugins)) throw new Error(`OpenCode 的 plugins 配置无效，未写入 ${path}`)
    return { path, source, entry: servers?.concerto_collaboration, plugins }
  }

  function readCredential() {
    if (!existsSync(credentialFile)) return null
    const credential = JSON.parse(readFileSync(credentialFile, 'utf8'))
    return credential?.agentId === AGENT_ID && /^[a-f0-9]{64}$/.test(credential.token) ? credential : null
  }

  function owned(entry) {
    return Array.isArray(entry?.command)
      && entry.command.includes('--native')
      && entry.command.includes(`--credential-file=${credentialFile}`)
  }

  function documents() {
    return configPaths().map(readDocument)
  }

  function view(agentId) {
    if (agentId !== AGENT_ID) return failure('unsupported', '此 Agent 没有自动配置的原厂接入。')
    try {
      const credential = readCredential()
      const doc = documents().find((document) => owned(document.entry))
      const lastSeenAt = credential ? seen.get(credential.token) ?? null : null
      return {
        ok: true, agentId, configured: Boolean(doc && credential), configPath: doc?.path ?? null,
        lastSeenAt,
      }
    } catch (error) {
      return failure('invalid_config', error.message)
    }
  }

  function update(doc, entry, plugin) {
    const formattingOptions = { insertSpaces: true, tabSize: 2 }
    let next = applyEdits(doc.source, modify(doc.source, ENTRY_PATH, entry, { formattingOptions }))
    const at = doc.plugins.findIndex((item) => item?.package === pluginPackage)
    if (at >= 0 || plugin) {
      next = applyEdits(next, modify(next, ['plugins', at < 0 ? -1 : at], plugin, {
        formattingOptions, isArrayInsertion: at < 0,
      }))
    }
    if (next === doc.source) return
    const original = `${doc.path}.concerto-native.bak`
    if (existsSync(doc.path) && !existsSync(original)) copyFileSync(doc.path, original)
    writeAtomic(doc.path, next)
  }

  function installPlugin(hubFile) {
    const modulePath = join(pluginDirectory, 'index.mjs')
    const packagePath = join(pluginDirectory, 'package.json')
    const source = readFileSync(new URL('./opencode-project-plugin.mjs', import.meta.url), 'utf8')
    const manifest = JSON.stringify({ name: 'concerto-project-delivery', type: 'module', exports: './index.mjs' })
    if (!existsSync(modulePath) || readFileSync(modulePath, 'utf8') !== source) writeAtomic(modulePath, source)
    if (!existsSync(packagePath) || readFileSync(packagePath, 'utf8') !== manifest) writeAtomic(packagePath, manifest)
    return { package: pluginPackage, options: { credentialFile, hubFile } }
  }

  function connect(agentId, { hubFile, stableProxyPath }) {
    if (agentId !== AGENT_ID) return failure('unsupported', '此 Agent 没有自动配置的原厂接入。')
    if (!hubFile || !stableProxyPath || !existsSync(stableProxyPath)) {
      return failure('hub_unavailable', 'Concerto 的本地 MCP 代理尚未就绪。')
    }
    try {
      const available = documents()
      if (available.some((document) => document.entry !== undefined && !owned(document.entry))) {
        return failure('conflict', '已有同名连接器 concerto_collaboration，请保留或重命名原有连接后重试。')
      }
      const doc = available.find((document) => owned(document.entry)) ?? available[0] ?? readDocument(jsoncPath)
      const runtime = resolveMcpBridgeRuntime()
      const entry = {
        type: 'local',
        command: [runtime.command, stableProxyPath, '--native', `--hub=${hubFile}`, `--credential-file=${credentialFile}`],
        codemode: false,
        timeout: 105000,
        ...(Object.keys(runtime.extraEnv).length ? { environment: runtime.extraEnv } : {}),
      }
      const existing = readCredential()
      if (!existing) writeAtomic(credentialFile, JSON.stringify({ agentId, token: randomBytes(32).toString('hex') }))
      try {
        update(doc, entry, installPlugin(hubFile))
      } catch (error) {
        if (!existing) rmSync(credentialFile, { force: true })
        throw error
      }
      return view(agentId)
    } catch (error) {
      return failure('invalid_config', error.message)
    }
  }

  function disconnect(agentId) {
    if (agentId !== AGENT_ID) return failure('unsupported', '此 Agent 没有自动配置的原厂接入。')
    try {
      rmSync(credentialFile, { force: true })
      seen.clear()
      for (const doc of documents()) {
        if (owned(doc.entry) || doc.plugins.some((item) => item?.package === pluginPackage)) {
          update(doc, owned(doc.entry) ? undefined : doc.entry)
        }
      }
      return view(agentId)
    } catch (error) {
      return failure('invalid_config', error.message)
    }
  }

  function authorize(token) {
    if (!/^[a-f0-9]{64}$/.test(token)) return null
    const credential = readCredential()
    return credential && timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(credential.token, 'hex'))
      ? credential : null
  }

  return {
    view, connect, disconnect, authorize,
    markSeen(credential) { seen.set(credential.token, new Date().toISOString()) },
  }
}
