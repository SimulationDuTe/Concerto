import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const withText = process.env.ACP_FIXTURE_PARTIAL_TEXT !== '0'

rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    return send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'acp-timeout-fixture', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fixture-timeout-session' } })
  }
  if (msg.method === 'session/prompt') {
    if (withText) {
      send({
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial work before timeout' } },
        },
      })
    }
    // Deliberately never answer session/prompt; hold the process open so the
    // adapter timeout path must decide the stop evidence itself.
    return
  }
  if (msg.method === 'session/cancel') return
})
