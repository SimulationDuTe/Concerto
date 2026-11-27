import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Phase 1 起渲染器不再打进 旧客户端包；钩子断言直接扫 packages/concerto-ui 源码。
function readUiSources() {
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (p.endsWith('.js') || p.endsWith('.jsx')) out.push(readFileSync(p, 'utf8'))
    }
  }
  walk(resolve('packages/concerto-ui'))
  return out.join('\n')
}
import {
  projectStructuredPulse,
  parseStructuredChecklistItem,
  projectPlanStages,
  buildTaskArtifactBadges,
} from '../packages/concerto-core/domain/structured_workspace.mjs'

const events = () => [
  { eventId: 'e1', type: 'team.view.updated', actor: { id: 'c1' }, taskId: '', recordedAt: '2026-01-01T00:00:00Z', payload: { summary: '更新指挥台' } },
  { eventId: 'e2', type: 'team.view.updated', actor: { id: 'c1' }, taskId: '', recordedAt: '2026-01-01T00:01:00Z', payload: { summary: '刷新当前进展' } },
  { eventId: 'e3', type: 'team.view.updated', actor: { id: 'c1' }, taskId: '', recordedAt: '2026-01-01T00:02:00Z', payload: { summary: '再次刷新' } },
  { eventId: 'e4', type: 'output.delta', actor: { id: 'w1' }, taskId: 'task-1', recordedAt: '2026-01-01T00:03:00Z', payload: { text: 'x'.repeat(40) } },
  { eventId: 'e5', type: 'skill.loaded', actor: { id: 'w1' }, taskId: 'task-1', recordedAt: '2026-01-01T00:04:00Z', payload: { name: 's' } },
  { eventId: 'e6', type: 'approval.requested', actor: { id: 'w1' }, taskId: 'task-1', recordedAt: '2026-01-01T00:05:00Z', payload: { command: 'rm -rf build' } },
  { eventId: 'e7', type: 'execution.failed', actor: { id: 'w2' }, taskId: 'task-2', recordedAt: '2026-01-01T00:06:00Z', payload: { reason: 'boom' } },
  { eventId: 'e8', type: 'result.submitted', actor: { id: 'w1' }, taskId: 'task-1', recordedAt: '2026-01-01T00:07:00Z', payload: { summary: '完成' } },
  { eventId: 'e9', type: 'task.steered', actor: { id: 'user' }, taskId: 'task-1', recordedAt: '2026-01-01T00:08:00Z', payload: { text: '补 401 用例' } },
]

test('projectStructuredPulse: consecutive duplicates merge, tech hidden by default, tones, truncation', () => {
  const out = projectStructuredPulse(events())
  const merged = out.items.find((item) => item.type === 'team.view.updated')
  assert.equal(merged.repeatCount, 3, '连续三条 team.view.updated 必须合并为一条')
  assert.equal(merged.summary, '再次刷新', '保留最新摘要')
  assert.equal(merged.recordedAt, '2026-01-01T00:02:00Z', '保留最新时间戳')
  assert.equal(out.items.every((item) => item.type !== 'output.delta'), true, '技术事件默认不出现')
  assert.equal(out.techCount, 2, '低噪技术事件仍计数')
  assert.equal(out.milestoneCount, 5)

  const techOut = projectStructuredPulse(events(), { includeTech: true })
  assert.equal(techOut.items.some((item) => item.type === 'output.delta'), true, 'includeTech 可恢复技术事件')
  assert.equal(techOut.items.some((item) => item.type === 'skill.loaded'), true)

  const byType = new Map(techOut.items.map((item) => [item.type, item]))
  assert.equal(byType.get('execution.failed').tone, 'blocked')
  assert.equal(byType.get('approval.requested').tone, 'attention')
  assert.equal(byType.get('result.submitted').tone, 'done')
  assert.equal(byType.get('task.steered').tone, 'steer')
  assert.equal(byType.get('team.view.updated').tone, 'info')

  const long = projectStructuredPulse([{ type: 'team.view.updated', recordedAt: '2026-01-01T00:00:00Z', payload: { summary: 'x'.repeat(120) } }])
  assert.ok(long.items[0].summary.length <= 49, '摘要必须截断到 48 字（含省略号）')
  assert.equal(long.items[0].detail.length, 120, '完整文本保留在 detail')

  const limited = projectStructuredPulse(events(), { limit: 2 })
  assert.equal(limited.items.length, 2)
  assert.equal(limited.latest.id, limited.items[0].id)
})

test('parseStructuredChecklistItem: task/member/depends extraction, verbose judgment, clean label', () => {
  const tasks = [
    { taskId: 'task-1', memberId: 'worker-1', dependsOn: [] },
    { taskId: 'task-2', memberId: 'worker-2', dependsOn: ['task-1'] },
  ]
  const withDeclared = parseStructuredChecklistItem({
    id: 'i1', label: '实现服务 handler（worker-1）', taskId: 'task-2', note: '保持 401 返回体',
  }, tasks)
  assert.equal(withDeclared.taskId, 'task-2')
  assert.equal(withDeclared.linkedTask.taskId, 'task-2')
  assert.equal(withDeclared.memberId, 'worker-2', '实时任务成员优先于括号标签')
  assert.deepEqual(withDeclared.dependsOn, ['task-1'])
  assert.equal(withDeclared.isVerboseDetail, false, '短注不折叠')
  assert.equal(withDeclared.detailText, '保持 401 返回体')

  const fromLabel = parseStructuredChecklistItem({
    id: 'i2', label: '补端到端测试 task-3（worker-1）· 依赖 task-1', note: '',
  }, [])
  assert.equal(fromLabel.taskId, 'task-3', '从 label 识别 taskId')
  assert.equal(fromLabel.memberId, 'worker-1', '从括号标签识别成员')
  assert.deepEqual(fromLabel.dependsOn, ['task-1'], '从 label/note 识别依赖')
  assert.equal(fromLabel.cleanLabel.includes('worker-1'), false, '成员尾注从主标题移除')
  assert.equal(fromLabel.cleanLabel.startsWith('补端到端测试'), true)

  const longNote = parseStructuredChecklistItem({ id: 'i3', label: '接口契约 task-9', note: 'a'.repeat(80) }, [])
  assert.equal(longNote.isVerboseDetail, true, '超过 64 字必须折叠')
  const multiLine = parseStructuredChecklistItem({ id: 'i4', label: '细则', note: 'line1\nline2' }, [])
  assert.equal(multiLine.isVerboseDetail, true, '多行必须折叠')
})

test('projectPlanStages: dependency levels, parallel marker, cycle safety', () => {
  const tasks = [
    { taskId: 'task-1', memberId: 'w1', dependsOn: [] },
    { taskId: 'task-2', memberId: 'w1', dependsOn: ['task-1'] },
    { taskId: 'task-3', memberId: 'w2', dependsOn: ['task-1'] },
    { taskId: 'task-4', memberId: 'w1', dependsOn: ['task-2', 'task-3'] },
  ]
  const items = [
    { id: 'goal', label: '目标：交付可验收接口', note: '约束：不改既有契约' },
    { id: 'a', label: '接口契约', taskId: 'task-1' },
    { id: 'b', label: '实现服务', taskId: 'task-2' },
    { id: 'c', label: '写测试', taskId: 'task-3' },
    { id: 'd', label: '汇总验收', taskId: 'task-4' },
  ]
  const projected = projectPlanStages(items, tasks)
  assert.equal(projected.canRenderStages, true)
  assert.equal(projected.stages[0].title, '目标与约束')
  assert.equal(projected.stages[0].items.some((item) => !item.taskId), true)
  const stage2 = projected.stages.find((stage) => stage.index === 2)
  assert.equal(stage2.parallel, true, '同深度多任务必须标并行')
  assert.ok(stage2.title.includes('并行'))
  const stage3 = projected.stages.find((stage) => stage.index === 3)
  assert.ok(stage3.title.includes('收口'), '末端单任务标收口')
  assert.equal(projected.stages.length, 4)

  const cyclicTasks = [
    { taskId: 'task-1', dependsOn: ['task-2'] },
    { taskId: 'task-2', dependsOn: ['task-1'] },
  ]
  const cyclic = projectPlanStages([{ id: 'a', label: 'A', taskId: 'task-1' }, { id: 'b', label: 'B', taskId: 'task-2' }], cyclicTasks)
  assert.equal(cyclic.canRenderStages, true)
  assert.ok(cyclic.stages.length >= 2, '含环时仍返回可渲染阶段且不抛错')

  assert.equal(projectPlanStages([{ id: 'only', label: '只有目标' }], []).canRenderStages, false)
})

test('buildTaskArtifactBadges: aggregated by taskId with latest version', () => {
  const badges = buildTaskArtifactBadges([
    { id: 'plan', type: 'checklist', title: '计划', version: 2, taskId: 'task-1' },
    { id: 'plan', type: 'checklist', title: '计划', version: 1, taskId: 'task-1' },
    { id: 'graph', type: 'mindmap', title: '导图', version: 1, taskId: 'task-1' },
    { id: 'away', type: 'table', title: '外部', version: 3, taskId: 'task-9' },
    { id: 'orphan', type: 'table', title: '无归属', version: 1 },
  ], [{ taskId: 'task-1' }])
  assert.equal(badges.size, 1, '只聚合存在任务的对象')
  const list = badges.get('task-1')
  assert.equal(list.length, 2)
  assert.equal(list[0].id, 'plan')
  assert.equal(list[0].version, 2, '同 id 保留最高版本且不重复')
  assert.equal(list.find((item) => item.id === 'graph').type, 'mindmap')
})

test('built bundle ships structured-workspace hooks without breaking pillar-1 invariants', () => {
  const raw = readUiSources()
  const bundle = raw
    .replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  assert.ok(bundle.includes('concerto-checklist-detail'), '清单长细则折叠样式必须进包')
  assert.ok(bundle.includes('data-concerto-checklist-view'), '清单/阶段流程切换钩子必须进包')
  assert.ok(bundle.includes('data-concerto-pulse-feed'), '实时脉搏钩子必须保留')
  assert.ok(bundle.includes('has([data-concerto-team-view])'), '支柱 1 限域清场 CSS 必须保留')
  assert.ok(bundle.includes('[data-composer-seat]'), '支柱 1 清场目标必须保留')
  assert.ok(bundle.includes('concerto-task-detail-tabs'), '任务详情子页签必须进包')
  assert.ok(bundle.includes('data-concerto-live-stage'), '乐团舞台钩子必须保留')
  assert.ok(bundle.includes('data-concerto-key-task'), '重点任务钩子必须保留')
  assert.ok(bundle.includes('prefers-reduced-motion'), '动效降级必须保留')
})
