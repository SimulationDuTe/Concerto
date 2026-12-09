#!/usr/bin/env node
/**
 * Concerto MCP Stdio Proxy — 供支持 stdio MCP 的外部 Agent（Antigravity/ACP、Claude Code、Gemini CLI、OpenCode、豆包工作端等）使用。
 *
 * 从 stdin 读取 JSON-RPC 2.0 行消息，通过单次执行令牌转发到 Concerto Host 的本地回环 MCP 端点，
 * 再将 JSON-RPC 响应逐行写回 stdout。零外部依赖，跨平台一致。
 *
 * 两种取址模式：
 * 1. 旧模式（完全兼容）：环境变量 CONCERTO_MCP_URL + CONCERTO_MCP_TOKEN 齐备时，启动即固定端点。
 * 2. 自动发现（--auto / CONCERTO_HUB_FILE / --hub=…）：每次请求现读 hub.json，Concerto 重启换端口、换令牌
 *    后无需重启本代理；端点文件缺失或 Concerto 未启动时返回 -32000 的 JSON-RPC error，绝不退出。
 *
 * 对外指挥模式（--external）：
 * - 地址只从 external-hub.json 读取，项目凭证只从本授权专属 credential 文件读取；
 * - 两者分开保存，代理不读取成员 hub.json，也不把项目 token 写进端点文件或日志。
 */
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const argValue = (name) => {
  const prefix = `--${name}=`
  const hit = argv.find((item) => item.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : ''
}

const externalMode = argv.includes('--external')
const nativeMode = argv.includes('--native')
const autoMode = nativeMode || argv.includes('--auto') || Boolean(process.env.CONCERTO_HUB_FILE) || Boolean(argValue('hub'))
const agentId = argValue('agent') || process.env.CONCERTO_AGENT_ID || ''
const credentialFile = argValue('credential-file') || process.env.CONCERTO_EXTERNAL_CREDENTIAL_FILE || ''
const hubFile = externalMode
  ? (argValue('external-hub') || process.env.CONCERTO_EXTERNAL_HUB_FILE || join(os.homedir(), '.concerto', 'external-hub.json'))
  : (argValue('hub') || process.env.CONCERTO_HUB_FILE || join(os.homedir(), '.concerto', 'hub.json'))

let fixedEndpoint = null
if (!autoMode && !externalMode) {
  const url = process.env.CONCERTO_MCP_URL
  const token = process.env.CONCERTO_MCP_TOKEN
  if (!url || !token) {
    process.stderr.write('[concerto-mcp-proxy] CONCERTO_MCP_URL and CONCERTO_MCP_TOKEN are required\n')
    process.exit(1)
  }
  fixedEndpoint = { url, token }
}
if ((externalMode || nativeMode) && !credentialFile) {
  process.stderr.write('[concerto-mcp-proxy] --credential-file is required for a scoped connection\n')
  process.exit(1)
}

function errorFor(id, code, message) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
}

function hasRequestId(msg) {
  return Boolean(msg) && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id')
    && msg.id !== undefined && msg.id !== null
}

/** 自动发现模式：每次转发都重读端点文件，Concerto 换端口 / 换令牌后无需重启本进程。 */
async function currentEndpoint() {
  if (fixedEndpoint) return fixedEndpoint
  let text
  try {
    text = await readFile(hubFile, 'utf8')
  } catch (error) {
    const code = error?.code === 'ENOENT' ? '找不到端点文件' : '无法读取端点文件'
    const hint = new Error(`${code} ${hubFile}（请先启动 Concerto 桌面端）`)
    hint.concertoOffline = true
    throw hint
  }
  let hub
  try {
    hub = JSON.parse(text)
  } catch {
    const hint = new Error(`端点文件内容损坏：${hubFile}（请重启 Concerto 桌面端重写该文件）`)
    hint.concertoOffline = true
    throw hint
  }
  if (!hub || typeof hub.url !== 'string' || !hub.url) {
    const hint = new Error(`端点文件缺少 url：${hubFile}（请重启 Concerto 桌面端重写该文件）`)
    hint.concertoOffline = true
    throw hint
  }
  if (!externalMode && !nativeMode) {
    if (typeof hub.token !== 'string' || !hub.token) {
      const hint = new Error(`端点文件缺少 token：${hubFile}（请重启 Concerto 桌面端重写该文件）`)
      hint.concertoOffline = true
      throw hint
    }
    return { url: hub.url, token: hub.token }
  }
  let credentialText
  try {
    credentialText = await readFile(credentialFile, 'utf8')
  } catch {
    const hint = new Error(nativeMode ? '原厂接入已断开，请在 Concerto 重新连接' : `找不到项目授权凭证：${credentialFile}（请确认该授权仍有效）`)
    hint.concertoOffline = true
    throw hint
  }
  let credential
  try {
    credential = JSON.parse(credentialText)
  } catch {
    const hint = new Error(`项目授权凭证损坏：${credentialFile}`)
    hint.concertoOffline = true
    throw hint
  }
  if (!credential || typeof credential.token !== 'string' || !credential.token) {
    const hint = new Error(`项目授权凭证缺少 token：${credentialFile}`)
    hint.concertoOffline = true
    throw hint
  }
  return { url: hub.url, token: credential.token }
}

async function forward(line) {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  const batch = Array.isArray(msg)
  const requestIds = batch ? msg.filter(hasRequestId).map((item) => item.id) : (hasRequestId(msg) ? [msg.id] : [])
  const hasId = requestIds.length > 0

  let endpoint
  try {
    endpoint = await currentEndpoint()
  } catch (error) {
    // 只有带 id 的请求才回错误；notification 静默丢弃，绝不往 stdout 写垃圾字节。
    if (!hasId) return
    const message = `Concerto 未运行：${String(error?.message || error)}`
    if (batch) {
      const errors = msg.filter(hasRequestId).map((item) => JSON.parse(errorFor(item.id, -32000, message)))
      process.stdout.write(`${JSON.stringify(errors)}\n`)
    } else {
      process.stdout.write(`${errorFor(msg.id, -32000, message)}\n`)
    }
    return
  }

  try {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${endpoint.token}`,
        ...(agentId ? { 'x-concerto-agent-id': agentId } : {}),
      },
      body: JSON.stringify(msg),
    })
    if (res.status === 204) return
    const text = await res.text()
    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`)
    } else if (hasId) {
      const message = `Empty MCP bridge response (HTTP ${res.status})`
      if (batch) {
        const errors = msg.filter(hasRequestId).map((item) => JSON.parse(errorFor(item.id, -32603, message)))
        process.stdout.write(`${JSON.stringify(errors)}\n`)
      } else {
        process.stdout.write(`${errorFor(msg.id, -32603, message)}\n`)
      }
    }
  } catch (error) {
    if (!hasId) return
    const offline = error?.concertoOffline === true
    const refused = /ECONNREFUSED|fetch failed/i.test(String(error?.message || error))
    const code = offline || refused ? -32000 : -32603
    const message = code === -32000
      ? `Concerto 未运行：${String(error?.message || error)}（请启动 Concerto 桌面端后重试）`
      : String(error?.message || error)
    if (batch) {
      const errors = msg.filter(hasRequestId).map((item) => JSON.parse(errorFor(item.id, code, message)))
      process.stdout.write(`${JSON.stringify(errors)}\n`)
    } else {
      process.stdout.write(`${errorFor(msg.id, code, message)}\n`)
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

let queue = Promise.resolve()
rl.on('line', (line) => {
  queue = queue.then(() => forward(line))
})
rl.on('close', () => {
  queue.finally(() => process.exit(0))
})
