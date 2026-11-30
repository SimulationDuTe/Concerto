import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'

const payload = { title: 'MCP delivery', objective: 'Edit and test', acceptance: ['test passes'], constraints: [], dependsOn: [], assigneeRole: 'worker' }

test('an unclaimed MCP execution survives desktop host restart without being marked unknown', () => {
  const statePath = join(mkdtempSync(join(tmpdir(), 'concerto-mcp-recovery-')), 'runtime.json')
  let runtime = createTeamRuntime({ statePath })
  runtime.bindSession('desk-commander', 'run-mcp', {
    projectId: 'project-mcp',
    teamId: 'team-mcp',
    commanderId: 'codex',
    members: [{ id: 'doubao', roleKind: 'worker', source: 'external', connector: 'doubao', workerChannel: 'mcp' }],
  })
  const created = runtime.submit({
    decisionId: 'create-mcp-task',
    expectedPlanRevision: runtime.getStatus('run-mcp').planRevision,
    action: 'create_task',
    payload,
  }, 'run-mcp', { kind: 'member', role: 'commander', id: 'codex' })
  assert.equal(created.ok, true)

  const started = runtime.startExecution('run-mcp', 'task-1', {
    memberId: 'doubao',
    connectorId: 'doubao',
    workerChannel: 'mcp',
    commandId: 'dispatch-mcp',
  })
  assert.equal(started.ok, true)
  assert.equal(runtime.getStatus('run-mcp').tasks[0].claimState, 'awaiting_claim')

  runtime = createTeamRuntime({ statePath })
  const status = runtime.getStatus('run-mcp')
  assert.equal(status.executions[0].state, 'running')
  assert.equal(status.executions[0].workerChannel, 'mcp')
  assert.equal(status.tasks[0].state, 'running')
  assert.equal(status.tasks[0].claimState, 'awaiting_claim')
  assert.equal(status.tasks[0].needsAdjudication, false)
})
