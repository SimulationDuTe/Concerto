/**
 * Pure domain projection for live RunMetrics radar (duration, reworks, estimated tokens).
 * Zero DSH imports, zero I/O.
 */

function parseMs(iso) {
  if (!iso || typeof iso !== 'string') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

export function computeRunMetrics(state, nowMs = Date.now()) {
  const tasksList = [...state.tasks.values()]
  const execsList = [...state.executions.values()]
  const eventsList = state.events ?? []
  const startMs = parseMs(state.metadata?.createdAt || eventsList[0]?.recordedAt)
  const endMs = parseMs(state.goalCompletion?.completedAt) ?? nowMs
  const elapsedMs = startMs !== null && endMs >= startMs ? endMs - startMs : 0

  const memberMap = new Map()
  const ensure = (mid) => {
    const id = mid || 'unknown'
    let rec = memberMap.get(id)
    if (!rec) {
      rec = { memberId: id, durationMs: 0, executions: 0, completedTasks: 0, reworks: 0, estimatedTokens: 0 }
      memberMap.set(id, rec)
    }
    return rec
  }
  for (const e of execsList) {
    const rec = ensure(e.memberId)
    rec.executions += 1
    const s = parseMs(e.startedAt || e.createdAt)
    const end = parseMs(e.finishedAt || e.settledAt || e.updatedAt)
      ?? (['running', 'waiting_input', 'waiting_approval'].includes(e.state) ? nowMs : s)
    if (s !== null && end !== null && end >= s) rec.durationMs += (end - s)
    const reported = Number(e.metrics?.usage?.total_tokens ?? e.metrics?.totalTokens ?? 0)
    const approxFromChars = Math.round(((e.metrics?.outputChars || 0) + (e.resultText?.length || 0)) / 3.2)
    rec.estimatedTokens += reported > 0 ? reported : approxFromChars
  }
  let totalReworks = 0
  for (const t of tasksList) {
    const workerExecs = execsList.filter((e) => e.taskId === t.taskId && e.kind !== 'review')
    const rw = Math.max(0, workerExecs.length - 1)
    totalReworks += rw
    const owner = t.memberId || workerExecs.at(-1)?.memberId
    if (owner) {
      const rec = ensure(owner)
      if (t.state === 'completed') rec.completedTasks += 1
      rec.reworks += rw
    }
  }
  const byMember = [...memberMap.values()].sort((a, b) => b.durationMs - a.durationMs)
  const estimatedTokens = byMember.reduce((sum, m) => sum + m.estimatedTokens, 0)
  return { elapsedMs, totalReworks, estimatedTokens, byMember }
}
