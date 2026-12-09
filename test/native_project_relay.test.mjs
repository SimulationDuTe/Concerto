
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import plugin from '../packages/concerto-core/desktop/opencode-project-plugin.mjs'

test('OpenCode keeps the original delivery when a follow-up socket resets', { timeout: 8000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'concerto-native-relay-'))
  const origin = { sessionId: 'ses-native', messageId: 'msg-original' }
  const running = { ok: true, taskId: 'task-1', stage: 'running', label: '正在修改与测试', finished: false }
  const completed = {
    ...running, stage: 'completed', label: '独立审查通过', finished: true,
    result: { id: 'result-1' }, review: { id: 'review-1', verdict: 'pass' },
  }
  const runningPosted = Promise.withResolvers()
  const completedPosted = Promise.withResolvers()
  let starts = 0
  let reads = 0
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks))
    const action = method.split('/').at(-1)
    let result
    if (action === 'preview') result = { ok: true, confirmation: 'verified' }
    if (action === 'start') {
      starts += 1
      assert.deepEqual(params.origin, origin)
      result = running
    }
    if (action === 'read') {
      reads += 1
      if (reads === 1) return req.socket.destroy()
      await completedPosted.promise
      result = completed
    }
    if (action === 'recover') {
      await runningPosted.promise
      result = { ok: true, reports: [{ origin, task: completed }] }
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const credentialFile = join(directory, 'credential.json')
  const hubFile = join(directory, 'hub.json')
  await writeFile(credentialFile, JSON.stringify({ token: 'test' }))
  await writeFile(hubFile, JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port }))
  const notices = []
  let approvals = 0
  let delegate
  const cleanup = await plugin.setup({
    location: { directory },
    options: { credentialFile, hubFile },
    permission: { hook() {}, assert() { approvals += 1 } },
    session: {
      context: () => [{ type: 'user', id: origin.messageId }],
      synthetic(notice) {
        notices.push(notice)
        if (notice.description.includes(running.label)) runningPosted.resolve()
        if (notice.description.includes(completed.label)) completedPosted.resolve()
      },
    },
    tool: { transform(add) { add({ add(tool) { if (tool.name === 'concerto_delegate_project_work') delegate = tool } }) } },
  })
  t.after(async () => {
    cleanup()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const receipt = await delegate.execute({
    worker: 'worker', reviewer: 'reviewer', title: '小改动', objective: '只修改指定文件', acceptance: ['测试通过'],
  }, { sessionID: origin.sessionId, signal: AbortSignal.timeout(6500), progress() {} })
  assert.equal(JSON.parse(receipt.content).review.id, 'review-1')
  assert.equal(approvals, 1)
  assert.equal(starts, 1)
  assert.equal(reads, 2)
  assert.deepEqual(notices.map((notice) => notice.description), [
    'Concerto · 正在修改与测试 · task-1', 'Concerto · 独立审查通过 · task-1',
  ])
  for (const notice of notices) {
    assert.equal(notice.sessionID, origin.sessionId)
    assert.equal(notice.metadata.originMessageId, origin.messageId)
    assert.equal(notice.resume, false)
  }
})
