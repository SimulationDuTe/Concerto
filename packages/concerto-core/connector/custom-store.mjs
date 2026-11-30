/**
 * 自定义外部 Agent / 单端协议绑定持久化与工厂模块（connectors.json / agent_protocols.json）。
 *
 * 支持三种协议模式：
 * - `acp`：本地 ACP（JSON-RPC 2.0 over stdio），支持流式输出、审批、会话恢复与原厂历史同步；
 * - `cli`：本地无头 CLI（支持 stdin 或 `{{prompt}}` 占位符）；
 * - `api`：OpenAI 兼容 API（DeepSeek / 豆包火山方舟 / Gemini / OpenRouter / Ollama 等，原生 SSE 流式输出）。
 *
 * API Key 密文隔离在同级 `.secrets.json`（0600）中，`list()` / `get()` 永远脱敏，不向前端或普通 JSON 泄露明文。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createAcpAdapter } from './acp-adapter.mjs'
import { createApiAdapter } from './api-adapter.mjs'
import { createCliAdapter, parseCommandLine } from './cli-adapter.mjs'

const VALID_MODES = new Set(['acp', 'cli', 'api'])
const ENV_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/

function secretsPathFor(filePath) {
  if (!filePath) return ''
  return filePath.endsWith('.json')
    ? filePath.replace(/\.json$/i, '.secrets.json')
    : `${filePath}.secrets.json`
}

export function slugifyConnectorId(name) {
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return base ? `custom-${base}` : `custom-agent-${Date.now().toString(36)}`
}

export function validateCustomConnectorInput(input, builtinIds = new Set()) {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'invalid', detail: 'connector configuration object required' }
  }
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
  if (!displayName || displayName.length > 64) {
    return { ok: false, code: 'invalid', detail: '请填写 1~64 字的 Agent 名称' }
  }
  const mode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : 'acp'
  if (!VALID_MODES.has(mode)) {
    return { ok: false, code: 'invalid', detail: '接入方式仅支持 acp、cli 或 api' }
  }
  const rawId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : slugifyConnectorId(displayName)
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(rawId)) {
    return { ok: false, code: 'invalid', detail: '连接器 ID 仅允许小写字母、数字、- 和 _' }
  }
  if (builtinIds.has(rawId)) {
    return { ok: false, code: 'conflict', detail: `ID "${rawId}" 与内置连接器重名，请更换名称` }
  }

  if (mode === 'api') {
    const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : ''
    const model = typeof input.model === 'string' ? input.model.trim() : ''
    const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    const rawKeyRef = typeof input.apiKeyRef === 'string' ? input.apiKeyRef.trim() : ''
    if (!baseUrl || !/^https?:\/\/\S+/.test(baseUrl)) {
      return { ok: false, code: 'invalid', detail: '请填写有效的 http(s) API Base URL' }
    }
    if (!model || model.length > 128) {
      return { ok: false, code: 'invalid', detail: '请填写有效的模型名称（model）' }
    }
    const isEnvRef = ENV_REF_RE.test(rawKey)
    const apiKeyRef = isEnvRef ? rawKey : (ENV_REF_RE.test(rawKeyRef) ? rawKeyRef : '')
    const secretApiKey = !isEnvRef && rawKey ? rawKey : ''
    return {
      ok: true,
      secretApiKey,
      clearApiKey: input.clearApiKey === true,
      record: {
        id: rawId,
        displayName,
        mode: 'api',
        command: `${model} @ ${baseUrl}`,
        baseUrl,
        model,
        ...(apiKeyRef ? { apiKeyRef } : {}),
        hasApiKey: Boolean(secretApiKey || apiKeyRef),
        updatedAt: new Date().toISOString(),
      },
    }
  }

  const command = typeof input.command === 'string' ? input.command.trim() : ''
  const parsed = parseCommandLine(command)
  if (!parsed) {
    return { ok: false, code: 'invalid', detail: '请填写有效的启动命令（注意引号需成对闭合）' }
  }
  return {
    ok: true,
    secretApiKey: '',
    clearApiKey: false,
    record: {
      id: rawId,
      displayName,
      mode,
      command,
      updatedAt: new Date().toISOString(),
    },
  }
}

export function buildCustomConnectorAdapter(record, { defaultCwd = '', apiKey = '' } = {}) {
  if (record.mode === 'api') {
    const resolvedKey = apiKey || record.apiKeyRef || record.apiKey || ''
    const adapter = createApiAdapter({
      id: record.id,
      displayName: record.displayName,
      baseUrl: record.baseUrl,
      model: record.model,
      apiKey: resolvedKey,
      description: `OpenAI 兼容 API（${record.model} @ ${record.baseUrl}）`,
    })
    return {
      ...adapter,
      custom: true,
      mode: 'api',
      baseUrl: record.baseUrl,
      model: record.model,
      command: record.command || `${record.model} @ ${record.baseUrl}`,
    }
  }
  const parsed = parseCommandLine(record.command)
  if (!parsed) throw new Error(`Invalid command for custom connector ${record.id}`)
  if (record.mode === 'acp') {
    const adapter = createAcpAdapter({
      id: record.id,
      displayName: record.displayName,
      bin: parsed.bin,
      binNames: [parsed.bin],
      args: parsed.args,
      defaultCwd,
      extraCandidates: [],
      description: `自定义 ACP Agent（${record.command}）`,
    })
    return { ...adapter, custom: true, mode: 'acp', command: record.command }
  }
  const adapter = createCliAdapter({
    id: record.id,
    displayName: record.displayName,
    command: record.command,
    defaultCwd,
    custom: true,
  })
  return { ...adapter, custom: true, mode: 'cli', command: record.command }
}

function redactRecord(rec, secrets) {
  if (!rec) return null
  const out = { ...rec }
  delete out.apiKey
  if (out.mode === 'api') {
    out.hasApiKey = Boolean(out.apiKeyRef || (secrets && secrets.has(out.id)))
  }
  return out
}

export function createCustomConnectorStore({ filePath = '' } = {}) {
  const secPath = secretsPathFor(filePath)
  let records = new Map()
  let secrets = new Map()

  function load() {
    if (secPath && existsSync(secPath)) {
      try {
        const rawSec = JSON.parse(readFileSync(secPath, 'utf8'))
        const map = rawSec?.secrets && typeof rawSec.secrets === 'object' ? rawSec.secrets : {}
        secrets = new Map()
        for (const [k, v] of Object.entries(map)) {
          if (typeof v === 'string' && v.trim()) secrets.set(k, v.trim())
        }
      } catch { /* ignore malformed secrets file */ }
    }
    if (!filePath || !existsSync(filePath)) return
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'))
      const list = Array.isArray(raw?.connectors) ? raw.connectors : []
      records = new Map()
      for (const item of list) {
        if (!item || typeof item.id !== 'string') continue
        if (item.mode === 'api' && typeof item.baseUrl === 'string' && typeof item.model === 'string') {
          records.set(item.id, redactRecord(item, secrets))
        } else if (typeof item.command === 'string') {
          records.set(item.id, redactRecord(item, secrets))
        }
      }
    } catch { /* ignore malformed custom file */ }
  }

  function save() {
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify({
      schemaVersion: 1,
      connectors: [...records.values()].map((r) => redactRecord(r, secrets)),
    }, null, 2))
    if (secPath) {
      const obj = {}
      for (const [k, v] of secrets.entries()) obj[k] = v
      writeFileSync(secPath, JSON.stringify({ schemaVersion: 1, secrets: obj }, null, 2), { mode: 0o600 })
    }
  }

  load()

  return {
    list() {
      return [...records.values()].map((r) => redactRecord(r, secrets))
    },
    get(id) {
      return redactRecord(records.get(id), secrets)
    },
    resolveApiKey(id) {
      const rec = records.get(id)
      if (!rec) return ''
      if (rec.apiKeyRef) return rec.apiKeyRef
      return secrets.get(id) ?? ''
    },
    upsert(record, { secretApiKey = '', clearApiKey = false } = {}) {
      const existing = records.get(record.id)
      if (clearApiKey || record.mode !== 'api') {
        secrets.delete(record.id)
      } else if (secretApiKey) {
        secrets.set(record.id, secretApiKey)
      }
      const next = redactRecord({
        ...record,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }, secrets)
      records.set(next.id, next)
      save()
      return redactRecord(next, secrets)
    },
    remove(id) {
      const existed = records.delete(id)
      const hadSec = secrets.delete(id)
      if (existed || hadSec) save()
      return existed
    },
  }
}
