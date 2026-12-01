import readline from 'node:readline'
import { appendFileSync } from 'node:fs'

/**
 * Controllable ACP reviewer fixture.
 *
 * It intentionally never answers session/prompt after a verdict. The adapter must
 * end the review turn itself once Runtime accepts submit_review. Modes:
 *   normal          - one valid verdict, then wait for session/cancel.
 *   reject_then_fix - invalid evidence first, then corrected evidence.
 *   duplicate       - valid verdict, then an immediate second submit_review.
 *   late_timeout    - valid verdict, ignore cancel, force the adapter timeout path.
 */
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const mode = process.env.ACP_FIXTURE_MODE || 'normal'
const taskId = process.env.ACP_FIXTURE_TASK_ID || ''
const targetExecutionId = process.env.ACP_FIXTURE_TARGET_EXECUTION_ID || ''
const targetResultId = process.env.ACP_FIXTURE_TARGET_RESULT_ID || ''
const evidence = process.env.ACP_FIXTURE_EVIDENCE || 'note.txt'
const pidFile = process.env.ACP_FIXTURE_PID_FILE || ''
const sessionId = `fixture-review-${process.pid}`
let mcpServer = null
let promptId = null
let nextMcpId = 1

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const record = (entry) => {
  if (!pidFile) return
  try { appendFileSync(pidFile, JSON.stringify({ pid: process.pid, mode, at: new Date().toISOString(), ...entry }) + '\n') } catch { /* ignore */ }
}

function mcpEndpoint() {
  const env = Array.isArray(mcpServer?.env) ? mcpServer.env : []
  const url = env.find((item) => item?.name === 'CONCERTO_MCP_URL')?.value
  const token = env.find((item) => item?.name === 'CONCERTO_MCP_TOKEN')?.value
  return url && token ? { url, token } : null
}

async function callTool(name, args) {
  const endpoint = mcpEndpoint()
  if (!endpoint) throw new Error('fixture did not receive CONCERTO MCP endpoint')
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${endpoint.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextMcpId++, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(8000),
  })
  const body = await response.json()
  const text = body?.result?.content?.[0]?.text ?? '{}'
  return JSON.parse(text)
}

function verdictArgs(evidenceRefs, reason) {
  return {
    taskId,
    executionId: targetExecutionId,
    resultId: targetResultId,
    verdict: 'pass',
    reason,
    evidenceRefs,
  }
}

function finishAfterCancel() {
  if (mode === 'late_timeout' || promptId === null) return
  send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } })
  promptId = null
}

rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }

  if (msg.method === 'initialize') {
    return send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'acp-review-verdict-fixture', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    })
  }

  if (msg.method === 'session/new') {
    mcpServer = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null
    record({ event: 'session.new', hasMcp: Boolean(mcpServer) })
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } })
  }

  if (msg.method === 'session/prompt') {
    promptId = msg.id
    record({ event: 'session.prompt', promptLength: String(msg.params?.prompt?.[0]?.text || '').length })
    ;(async () => {
      try {
        if (mode === 'reject_then_fix') {
          const rejected = await callTool('submit_review', verdictArgs(['not-bound.txt'], 'first attempt uses unbound evidence'))
          record({ event: 'submit_review.rejected', result: rejected })
        }
        const accepted = await callTool('submit_review', verdictArgs([evidence], `verified ${evidence}`))
        record({ event: 'submit_review.accepted', result: accepted })
        if (mode === 'duplicate') {
          const duplicate = await callTool('submit_review', verdictArgs([evidence], `duplicate ${evidence}`))
          record({ event: 'submit_review.duplicate', result: duplicate })
        }
      } catch (error) {
        record({ event: 'fixture.error', detail: String(error?.message || error) })
      }
    })()
    return
  }

  if (msg.method === 'session/cancel') {
    record({ event: 'session.cancel' })
    finishAfterCancel()
  }
})
