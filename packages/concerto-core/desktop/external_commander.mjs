/**
 * 项目级「对外指挥 MCP」。
 *
 * 与成员 Hub 完全分开：成员 Hub 继续用桌面启动 token + agentId 领取任务；
 * 本入口只接受授权记录生成的项目凭证，并在每次 initialize 后的 tools/list / tools/call
 * 重新核对项目、Commander 席位和 Runtime 运行绑定。
 *
 * 安全边界：
 * - 凭证只在服务端生成并落到 stateDir 下的 0600 文件；授权列表、日志和工具回执不含明文 token。
 * - 工具参数不能携带 projectId / sessionId / roleKind，项目与角色只从授权记录解析。
 * - 固定版本成果必须属于该任务当前/历史交付，或已完成依赖的交付。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readJsonBody, sendJson } from '../runtime/http.mjs'

export const EXTERNAL_MCP_PROTOCOL_VERSION = '2025-06-18'

const GRANT_FILE_VERSION = 1
const REQUEST_FILE_VERSION = 1
const CARD_SUMMARY_MAX = 600
const REVIEW_REASON_MAX = 400
const ARTIFACT_LIMIT = 24
const CREDENTIAL_DIR = ['desktop', 'external-commanders']

const EXTERNAL_TOOLS = [
  {
    name: 'list_members',
    description: 'List the visible members of the authorized Concerto project with role and execution readiness. No arguments.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'delegate_task',
    description: 'Delegate one task to a named worker in the authorized project. The same requestId replays the original request; reusing it with different content is rejected. On an accepted dispatch, end this assistant turn; Runtime owns progress, updates the original message/project panel, and starts independent review when the worker settles. Do not poll or sleep.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'memberId', 'title', 'objective', 'acceptance'],
      properties: {
        requestId: { type: 'string', minLength: 1, maxLength: 128 },
        memberId: { type: 'string', minLength: 1, maxLength: 128 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        objective: { type: 'string', minLength: 1, maxLength: 8000 },
        acceptance: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1, maxLength: 500 } },
        constraints: { type: 'array', items: { type: 'string', maxLength: 500 } },
        dependsOn: { type: 'array', items: { type: 'string', maxLength: 128 } },
      },
    },
  },
  {
    name: 'get_task_status',
    description: 'Read the current Runtime projection for one task in the authorized project: state, execution, block reason, delivery summary, review conclusion and pinned artifact references. This is a user/decision query, not a waiting mechanism; do not poll it while a dispatched task is running.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId'],
      properties: { taskId: { type: 'string', minLength: 1, maxLength: 128 } },
    },
  },
  {
    name: 'read_artifact',
    description: 'Read one pinned structured artifact belonging to the task delivery or a completed dependency. File evidence returns safe metadata and its reference only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'artifactRef'],
      properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 128 },
        artifactRef: { type: 'string', minLength: 1, maxLength: 500 },
      },
    },
  },
]

const toolResult = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
  structuredContent: payload,
  isError: payload?.ok === false,
})

const errorBody = (id, code, message, data = null) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data ? { data } : {}) },
})

const isLoopback = (req) => {
  const address = req.socket?.remoteAddress || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

const text = (value, max = 0) => {
  const out = typeof value === 'string' ? value.trim() : ''
  return max > 0 ? out.slice(0, max) : out
}

const stringList = (value, max = 0) => {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim().slice(0, max || undefined))
}

const hashToken = (token) => createHash('sha256').update(String(token || ''), 'utf8').digest('hex')

const sameHash = (left, right) => {
  const a = Buffer.from(String(left || ''), 'utf8')
  const b = Buffer.from(String(right || ''), 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

const publicGrant = (grant) => ({
  grantId: grant.grantId,
  projectId: grant.projectId,
  memberId: grant.memberId,
  displayName: grant.displayName,
  status: grant.revokedAt ? 'revoked' : 'active',
  createdAt: grant.createdAt,
  ...(grant.lastUsedAt ? { lastUsedAt: grant.lastUsedAt } : {}),
  ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
})

function writeAtomic(target, payload, mode = 0o600) {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode })
  renameSync(tmp, target)
}

function readJson(target, fallback) {
  if (!existsSync(target)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

const requestKey = (grantId, requestId) => `${grantId}:${requestId}`

const normalizeContent = (input = {}) => ({
  memberId: text(input.memberId),
  title: text(input.title),
  objective: text(input.objective),
  acceptance: stringList(input.acceptance),
  constraints: stringList(input.constraints),
  dependsOn: [...new Set(stringList(input.dependsOn))].sort(),
})

const contentHashOf = (input) => createHash('sha256')
  .update(JSON.stringify(normalizeContent(input)), 'utf8')
  .digest('hex')

const stateOfTask = (task) => task?.state || 'pending'

const statusOfTask = (task) => {
  if (!task) return 'unknown'
  return ['running', 'review'].includes(task.state) ? 'dispatched' : task.state
}

const viewRefOf = (entry) => {
  if (!entry || typeof entry !== 'object') return ''
  if (typeof entry.ref === 'string' && /^[a-zA-Z]+:[^@]+@v\d+$/.test(entry.ref)) return entry.ref
  if (typeof entry.type === 'string' && entry.id && Number.isInteger(entry.version)) {
    return `${entry.type}:${entry.id}@v${entry.version}`
  }
  return ''
}

const parseArtifactRef = (value) => {
  if (typeof value !== 'string') return null
  const match = /^([a-zA-Z]+):([^@]+)@v(\d+)$/.exec(value.trim())
  if (!match) return null
  return { type: match[1], id: match[2], version: Number(match[3]) }
}

const normalizeViewArtifact = (entry, resultId) => {
  const ref = viewRefOf(entry)
  if (!ref) return null
  const parsed = parseArtifactRef(ref)
  return {
    kind: 'view',
    ref,
    type: parsed?.type || entry.type || null,
    id: parsed?.id || entry.id || null,
    version: parsed?.version ?? entry.version ?? null,
    title: text(entry.title || parsed?.id || '', 160),
    resultId: resultId || null,
  }
}

const normalizeFileArtifact = (entry, resultId) => {
  const ref = typeof entry?.ref === 'string' && entry.ref.trim()
    ? entry.ref.trim()
    : (typeof entry === 'string' ? entry.trim() : '')
  if (!ref) return null
  return {
    kind: 'file',
    ref,
    name: basename(ref),
    ...(Number.isInteger(entry?.bytes) ? { bytes: entry.bytes } : {}),
    ...(typeof entry?.sha256 === 'string' ? { sha256: entry.sha256 } : {}),
    resultId: resultId || null,
  }
}

const artifactsFromResult = (result) => {
  if (!result || typeof result !== 'object') return []
  const out = []
  const seen = new Set()
  const add = (artifact) => {
    if (!artifact || !artifact.ref || seen.has(artifact.ref)) return
    seen.add(artifact.ref)
    out.push(artifact)
  }
  const evidence = Array.isArray(result.delivery?.evidence) ? result.delivery.evidence : []
  for (const entry of evidence) {
    if (entry?.kind === 'view') add(normalizeViewArtifact(entry, result.resultId))
    else if (entry?.kind === 'file') add(normalizeFileArtifact(entry, result.resultId))
  }
  for (const ref of Array.isArray(result.artifactRefs) ? result.artifactRefs : []) {
    const view = parseArtifactRef(ref)
    if (view) add(normalizeViewArtifact({ type: view.type, id: view.id, version: view.version, ref }, result.resultId))
    else add(normalizeFileArtifact({ ref }, result.resultId))
  }
  return out.slice(0, ARTIFACT_LIMIT)
}

const completedAncestorIds = (task, tasksById) => {
  const found = new Set()
  const queue = [...(task.dependsOn || [])]
  const visited = new Set([task.taskId])
  while (queue.length > 0) {
    const id = queue.shift()
    if (!id || visited.has(id)) continue
    visited.add(id)
    const dep = tasksById.get(id)
    if (!dep) continue
    if (dep.state === 'completed') found.add(id)
    for (const parent of dep.dependsOn || []) {
      if (!visited.has(parent)) queue.push(parent)
    }
  }
  return found
}

const collectArtifacts = (task, tasksById, { history = false } = {}) => {
  if (!task) return []
  const artifacts = []
  const seen = new Set()
  const addResult = (result) => {
    for (const artifact of artifactsFromResult(result)) {
      if (seen.has(artifact.ref)) continue
      seen.add(artifact.ref)
      artifacts.push(artifact)
    }
  }
  addResult(task.result)
  if (history) {
    for (const event of Array.isArray(task.deliveryHistory) ? task.deliveryHistory : []) {
      if (event?.type === 'result.submitted') addResult(event.payload?.result)
    }
  }
  const deps = completedAncestorIds(task, tasksById)
  for (const id of deps) {
    const dep = tasksById.get(id)
    addResult(dep?.result)
    for (const event of Array.isArray(dep?.deliveryHistory) ? dep.deliveryHistory : []) {
      if (event?.type === 'result.submitted') addResult(event.payload?.result)
    }
  }
  return artifacts.slice(0, ARTIFACT_LIMIT)
}

const reviewOf = (review) => {
  if (!review || typeof review !== 'object') return null
  return {
    reviewId: review.reviewId || null,
    verdict: review.verdict || null,
    reason: text(review.reason || '', REVIEW_REASON_MAX),
    resultId: review.resultId || null,
    executionId: review.executionId || review.reviewExecutionId || null,
    memberId: review.memberId || review.actor?.id || null,
    at: review.at || null,
    ...(Array.isArray(review.pinnedObjectVersions) ? {
      pinnedObjectVersions: review.pinnedObjectVersions.slice(0, 8).map((item) => ({
        type: item?.type || null,
        id: item?.id || null,
        version: item?.version ?? null,
        title: item?.title || null,
      })),
    } : {}),
  }
}

const executionOf = (snapshot, task) => {
  const list = Array.isArray(snapshot?.executions) ? snapshot.executions : []
  return list.find((item) => item.executionId === task?.executionId) || null
}

const taskView = (snapshot, projectId, task) => {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const tasksById = new Map(tasks.map((item) => [item.taskId, item]))
  const waitingOn = (task.dependsOn || []).filter((id) => tasksById.get(id)?.state !== 'completed')
  const execution = executionOf(snapshot, task)
  const planGate = snapshot?.planGate
  const gate = waitingOn.length > 0
    ? 'dependency'
    : (planGate && planGate.status !== 'approved' ? 'plan_approval' : (snapshot?.paused ? 'paused' : (task.state === 'blocked' ? 'blocked' : null)))
  return {
    ok: true,
    projectId,
    taskId: task.taskId,
    title: task.title || task.taskId,
    state: task.state,
    status: statusOfTask(task),
    memberId: task.memberId || task.preferredMemberId || null,
    executionId: task.executionId || null,
    execution: execution ? {
      executionId: execution.executionId,
      memberId: execution.memberId,
      state: execution.state,
      attempt: task.attempt ?? 0,
      startedAt: execution.startedAt || null,
      updatedAt: execution.updatedAt || null,
      ...(execution.finishedAt ? { finishedAt: execution.finishedAt } : {}),
    } : null,
    blockedReason: task.blockedReason || null,
    waitingOn,
    ...(gate ? { gate } : {}),
    ...(task.result ? {
      result: {
        resultId: task.result.resultId || null,
        summary: text(task.result.summary || '', CARD_SUMMARY_MAX),
        summaryTruncated: String(task.result.summary || '').length > CARD_SUMMARY_MAX,
        at: task.result.at || null,
        artifactRefs: Array.isArray(task.result.artifactRefs) ? task.result.artifactRefs.slice(0, ARTIFACT_LIMIT) : [],
      },
    } : {}),
    review: reviewOf(task.review),
    artifacts: collectArtifacts(task, tasksById),
    updatedAt: task.updatedAt || null,
  }
}

/**
 * @param {object} options
 * @param {object} options.runtime Team Runtime
 * @param {object} options.workspaceStore 项目存储
 * @param {Function} options.delegateTask 既有 `delegateTask(input, caller, scope)`
 * @param {Function} [options.inspectMembers] `(project, snapshot) => capabilities[]`
 * @param {Function} options.readFixedVersion `(scope, { id, version }) => object`
 * @param {string} options.stateDir 状态根目录
 * @param {Function} [options.now]
 */
export function createExternalCommanderMcp({
  runtime,
  workspaceStore,
  delegateTask,
  inspectMembers = null,
  readFixedVersion,
  ensureBinding = null,
  stateDir,
  now = () => new Date().toISOString(),
} = {}) {
  const grantsPath = join(stateDir || '.', 'desktop', 'external_commanders.json')
  const requestsPath = join(stateDir || '.', 'desktop', 'external_requests.json')
  const credentialDir = join(stateDir || '.', ...CREDENTIAL_DIR)
  const grants = new Map()
  const requests = new Map()
  const inflight = new Map()
  const endpoints = { url: null, hubFile: null, stableProxyPath: null }

  const load = () => {
    const stored = readJson(grantsPath, { version: GRANT_FILE_VERSION, grants: [] })
    for (const raw of Array.isArray(stored.grants) ? stored.grants : []) {
      if (!raw?.grantId || !raw?.projectId || !raw?.memberId || !raw?.tokenHash) continue
      grants.set(raw.grantId, {
        grantId: raw.grantId,
        projectId: raw.projectId,
        memberId: raw.memberId,
        displayName: text(raw.displayName || raw.grantId, 64),
        tokenHash: raw.tokenHash,
        credentialFile: raw.credentialFile || '',
        createdAt: raw.createdAt || now(),
        ...(raw.lastUsedAt ? { lastUsedAt: raw.lastUsedAt } : {}),
        ...(raw.revokedAt ? { revokedAt: raw.revokedAt } : {}),
      })
    }
    const storedRequests = readJson(requestsPath, { version: REQUEST_FILE_VERSION, requests: [] })
    for (const raw of Array.isArray(storedRequests.requests) ? storedRequests.requests : []) {
      if (!raw?.grantId || !raw?.requestId) continue
      requests.set(requestKey(raw.grantId, raw.requestId), { ...raw })
    }
  }

  const persistGrants = () => writeAtomic(grantsPath, {
    version: GRANT_FILE_VERSION,
    grants: [...grants.values()].map((grant) => ({ ...grant })),
  })

  const persistRequests = () => writeAtomic(requestsPath, {
    version: REQUEST_FILE_VERSION,
    requests: [...requests.values()],
  })

  const projectOf = (grant) => workspaceStore?.getProject?.(grant?.projectId) ?? null

  const configOf = (grant) => {
    const proxyPath = endpoints.stableProxyPath || join(stateDir || '.', 'bin', 'concerto-mcp-proxy.mjs')
    const hubFile = endpoints.hubFile || join(stateDir || '.', 'external-hub.json')
    const key = `concerto-${grant.projectId}-${grant.grantId}`.replace(/[^a-zA-Z0-9._-]+/g, '-')
    return {
      mcpServers: {
        [key]: {
          command: 'node',
          args: [
            proxyPath,
            '--external',
            `--credential-file=${grant.credentialFile}`,
            `--external-hub=${hubFile}`,
          ],
        },
      },
    }
  }

  const grantView = (grant) => publicGrant(grant)

  const getConfig = (projectId, grantId) => {
    const id = text(projectId)
    const gid = text(grantId)
    const grant = grants.get(gid)
    if (!grant || grant.projectId !== id) return { ok: false, code: 'not_found', detail: 'external commander grant not found' }
    if (grant.revokedAt) return { ok: false, code: 'unauthorized', detail: 'external commander grant is revoked' }
    return { ok: true, grant: publicGrant(grant), config: configOf(grant) }
  }

  const findGrantByToken = (token) => {
    const wanted = hashToken(token)
    for (const grant of grants.values()) {
      if (sameHash(grant.tokenHash, wanted)) return grant
    }
    return null
  }

  const authorize = (grant) => {
    if (!grant || grant.revokedAt) return { ok: false, code: 'unauthorized', detail: 'external commander grant is revoked or unknown' }
    const project = projectOf(grant)
    if (!project) return { ok: false, code: 'not_found', detail: 'authorized project no longer exists' }
    if (project.roster?.commander !== grant.memberId) {
      return { ok: false, code: 'unauthorized', detail: 'the authorized commander seat is no longer assigned in this project' }
    }
    const binding = runtime.getBinding(project.sessionId)
      || (typeof ensureBinding === 'function' ? ensureBinding(project) : null)
    if (!binding?.teamSessionId) return { ok: false, code: 'unauthorized', detail: 'project runtime binding is not available' }
    if (binding.memberId !== grant.memberId || binding.roleKind !== 'commander') {
      return { ok: false, code: 'unauthorized', detail: 'the authorized commander runtime binding is no longer valid' }
    }
    const snapshot = runtime.getStatus(binding.teamSessionId)
    if (!snapshot?.metadata || snapshot.metadata.commanderId !== grant.memberId) {
      return { ok: false, code: 'unauthorized', detail: 'project runtime is not owned by the authorized commander' }
    }
    const at = now()
    if (!grant.lastUsedAt || Date.parse(at) - Date.parse(grant.lastUsedAt) > 1500) {
      grant.lastUsedAt = at
      persistGrants()
    }
    return {
      ok: true,
      grant,
      project,
      binding,
      snapshot,
      projectId: project.projectId,
      scope: {
        ...binding,
        projectId: project.projectId,
        sessionId: project.sessionId,
        roleKind: 'commander',
        memberId: grant.memberId,
      },
    }
  }

  const membersOf = (ctx) => {
    const metadata = ctx.snapshot.metadata || {}
    const caps = typeof inspectMembers === 'function' ? inspectMembers(ctx.project, ctx.snapshot) : []
    const capById = new Map((Array.isArray(caps) ? caps : []).map((cap) => [cap.memberId, cap]))
    const rawMembers = [
      metadata.commander ? { ...metadata.commander, roleKind: 'commander' } : null,
      ...(Array.isArray(metadata.members) ? metadata.members : []),
    ].filter(Boolean)
    const tasks = Array.isArray(ctx.snapshot.tasks) ? ctx.snapshot.tasks : []
    return rawMembers.map((member) => {
      const cap = capById.get(member.id) || {}
      const active = tasks
        .filter((task) => task.memberId === member.id && ['pending', 'running', 'review', 'blocked'].includes(task.state))
        .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))[0] || null
      const statusCode = cap.verificationStatus || ''
      const executable = cap.coordinatorOnly !== true && cap.profile !== 'none' &&
        !['preset_unreloaded', 'preset_stale', 'preset_broken', 'connector_missing'].includes(statusCode)
      const role = member.roleKind || cap.roleKind || 'worker'
      const busy = Boolean(active && ['running', 'review'].includes(active.state))
      return {
        memberId: member.id,
        displayName: text(member.name || member.displayName || member.id, 80),
        role,
        executable,
        status: busy ? 'busy' : (executable ? 'ready' : 'unavailable'),
        canDelegate: role === 'worker' && executable && !busy,
        ...(active ? { activeTaskId: active.taskId, activeTaskState: active.state } : {}),
        ...(!executable && statusCode ? { detail: statusCode } : {}),
      }
    })
  }

  const taskOf = (ctx, taskId) => {
    const id = text(taskId, 128)
    if (!id) return null
    return (Array.isArray(ctx.snapshot.tasks) ? ctx.snapshot.tasks : []).find((task) => task.taskId === id) || null
  }

  const delegateReceipt = (ctx, out, record, replayed) => {
    const task = out.taskId ? taskOf(ctx, out.taskId) : null
    const status = out.status || statusOfTask(task)
    const state = out.state || stateOfTask(task)
    const accepted = out.ok !== false
    return {
      ok: accepted,
      requestId: record.requestId,
      acceptedAt: record.createdAt,
      replayed,
      projectId: ctx.projectId,
      ...(out.taskId ? { taskId: out.taskId } : {}),
      memberId: out.memberId || task?.memberId || record.memberId,
      status,
      state,
      ...(out.executionId || task?.executionId ? { executionId: out.executionId || task.executionId } : {}),
      ...(out.reason || task?.blockedReason ? { reason: out.reason || task.blockedReason } : {}),
      ...(Array.isArray(out.waitingOn) && out.waitingOn.length > 0 ? { waitingOn: out.waitingOn } : {}),
      ...(out.gate ? { gate: out.gate } : {}),
      ...(out.detail ? { detail: out.detail } : {}),
      ...(out.code ? { code: out.code } : {}),
      ...(accepted ? { accepted: true } : {}),
      ...(accepted && status === 'dispatched' ? {
        nextAction: 'end_turn',
        doNotPoll: true,
        runtimeOwnsProgress: true,
        autoReview: task ? task.requiresReview !== false : true,
        handoff: 'Dispatch accepted. Runtime owns progress and will update the original message and project panel. End this assistant turn now; do not call get_task_status repeatedly or wait in a sleep loop. Runtime will wake you only when a decision is required.',
      } : {}),
      ...(accepted && status === 'pending' && out.gate === 'dependency' ? {
        nextAction: 'end_turn',
        doNotPoll: true,
        runtimeOwnsProgress: true,
        handoff: 'Task accepted and queued on its dependency. Runtime will cascade it when the prerequisite completes; end this turn and do not poll.',
      } : {}),
      ...(accepted && status === 'pending' && out.gate === 'plan_approval' ? {
        nextAction: 'await_user',
        doNotPoll: true,
        handoff: 'Task is waiting for plan approval. Stop this turn; the user must approve the current plan before Runtime can dispatch.',
      } : {}),
    }
  }

  const delegate = async (ctx, args = {}) => {
    if (args.projectId !== undefined || args.sessionId !== undefined || args.roleKind !== undefined || args.memberRole !== undefined) {
      return { ok: false, code: 'forbidden', detail: 'project, session and role are fixed by the authorization record' }
    }
    const requestId = text(args.requestId, 128)
    const memberId = text(args.memberId)
    const title = text(args.title, 200)
    const objective = text(args.objective, 8000)
    const acceptance = stringList(args.acceptance, 500)
    const constraints = stringList(args.constraints, 500)
    const dependsOn = [...new Set(stringList(args.dependsOn, 128))]
    if (!requestId) return { ok: false, code: 'invalid', detail: 'requestId required' }
    if (!memberId) return { ok: false, code: 'invalid', detail: 'memberId required' }
    if (!title) return { ok: false, code: 'invalid', detail: 'title required' }
    if (!objective) return { ok: false, code: 'invalid', detail: 'objective required' }
    if (acceptance.length === 0) return { ok: false, code: 'invalid', detail: 'acceptance requires at least one criterion' }
    const contentHash = contentHashOf({ memberId, title, objective, acceptance, constraints, dependsOn })
    const key = requestKey(ctx.grant.grantId, requestId)
    const previous = requests.get(key)
    if (previous && previous.contentHash !== contentHash) {
      return { ok: false, code: 'conflict', requestId, detail: 'requestId was already used with different request content' }
    }
    if (previous?.taskId) {
      const task = taskOf(ctx, previous.taskId)
      if (task) return delegateReceipt(ctx, { ok: true, taskId: task.taskId, memberId: task.memberId, status: statusOfTask(task), state: task.state, executionId: task.executionId }, previous, true)
      return { ok: false, code: 'not_found', requestId, detail: 'the task bound to this requestId no longer exists' }
    }
    if (inflight.has(key)) return inflight.get(key)

    const run = (async () => {
      const createdAt = previous?.createdAt || now()
      const record = previous || {
        grantId: ctx.grant.grantId,
        requestId,
        projectId: ctx.projectId,
        memberId,
        contentHash,
        createdAt,
        updatedAt: createdAt,
        status: 'submitting',
      }
      record.memberId = memberId
      record.contentHash = contentHash
      record.updatedAt = now()
      requests.set(key, record)
      persistRequests()
      const scope = {
        ...ctx.binding,
        projectId: ctx.projectId,
        sessionId: ctx.project.sessionId,
        roleKind: 'commander',
        memberId: ctx.grant.memberId,
        turnId: `external:${ctx.grant.grantId}:${requestId}`,
        externalClient: { id: ctx.grant.grantId, name: ctx.grant.displayName },
        externalRequestId: requestId,
      }
      let out
      try {
        out = await delegateTask({ memberId, title, objective, acceptance, constraints, dependsOn }, {
          kind: 'external',
          id: ctx.grant.grantId,
          name: ctx.grant.displayName,
        }, scope)
      } catch (error) {
        out = { ok: false, code: 'invalid', detail: String(error?.message || error) }
      }
      record.updatedAt = now()
      if (out?.ok && out.taskId) {
        record.taskId = out.taskId
        record.executionId = out.executionId || null
        record.status = out.status || 'dispatched'
      } else if (out?.status === 'waiting_plan_approval') {
        record.status = 'waiting_plan_approval'
        record.detail = out.detail || null
      } else {
        record.status = out?.code || 'rejected'
        record.detail = out?.detail || null
      }
      persistRequests()
      return delegateReceipt(ctx, out || {}, record, Boolean(previous))
    })()
    inflight.set(key, run)
    try {
      return await run
    } finally {
      inflight.delete(key)
    }
  }

  const status = (ctx, args = {}) => {
    const task = taskOf(ctx, args.taskId)
    if (!task) return { ok: false, code: 'not_found', detail: `task "${text(args.taskId)}" not found in this project` }
    return taskView(ctx.snapshot, ctx.projectId, task)
  }

  const readArtifact = (ctx, args = {}) => {
    const task = taskOf(ctx, args.taskId)
    if (!task) return { ok: false, code: 'not_found', detail: `task "${text(args.taskId)}" not found in this project` }
    const raw = text(args.artifactRef, 500)
    if (!raw) return { ok: false, code: 'invalid', detail: 'artifactRef required' }
    const tasksById = new Map((Array.isArray(ctx.snapshot.tasks) ? ctx.snapshot.tasks : []).map((item) => [item.taskId, item]))
    const allowed = collectArtifacts(task, tasksById, { history: true })
    const hit = allowed.find((artifact) => artifact.ref === raw)
    if (!hit) return { ok: false, code: 'not_found', detail: 'artifact is not part of this task delivery or an authorized dependency' }
    if (hit.kind === 'file') {
      return {
        ok: true,
        kind: 'file',
        projectId: ctx.projectId,
        taskId: task.taskId,
        resultId: hit.resultId || null,
        artifactRef: hit.ref,
        name: hit.name,
        ...(hit.bytes !== undefined ? { bytes: hit.bytes } : {}),
        ...(hit.sha256 ? { sha256: hit.sha256 } : {}),
      }
    }
    const out = readFixedVersion(ctx.scope, { id: hit.id, version: hit.version })
    if (!out?.ok) return { ...out, projectId: ctx.projectId, taskId: task.taskId, artifactRef: hit.ref }
    return {
      ...out,
      ok: true,
      kind: 'view',
      projectId: ctx.projectId,
      taskId: task.taskId,
      resultId: hit.resultId || null,
      artifactRef: hit.ref,
    }
  }

  async function callTool(ctx, name, args = {}) {
    if (Object.keys(args).some((key) => ['projectId', 'sessionId', 'roleKind', 'memberRole', 'commanderId'].includes(key))) {
      return { ok: false, code: 'forbidden', detail: 'project, session and role are fixed by the authorization record' }
    }
    if (name === 'list_members') return { ok: true, projectId: ctx.projectId, members: membersOf(ctx) }
    if (name === 'delegate_task') return delegate(ctx, args)
    if (name === 'get_task_status') return status(ctx, args)
    if (name === 'read_artifact') return readArtifact(ctx, args)
    return { ok: false, code: 'not_found', detail: `unknown external commander tool: ${name}` }
  }

  async function handleMessage(message, grant) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { status: 400, body: errorBody(null, -32600, 'Invalid Request') }
    }
    const id = message.id ?? null
    const method = String(message.method || '')
    const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id')
    if (method === 'initialize') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: EXTERNAL_MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'concerto-external-commander', version: '0.1.0' },
          },
        },
      }
    }
    if (method === 'notifications/initialized' || (isNotification && method.startsWith('notifications/'))) {
      return { status: 204, body: null }
    }
    if (method === 'ping') return { status: 200, body: { jsonrpc: '2.0', id, result: {} } }
    if (method !== 'tools/list' && method !== 'tools/call') {
      return { status: 200, body: errorBody(id, -32601, `Method not found: ${method}`) }
    }
    const ctx = authorize(grant)
    if (!ctx.ok) {
      return {
        status: 200,
        body: errorBody(id, -32003, ctx.detail, { code: ctx.code }),
      }
    }
    if (method === 'tools/list') {
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: { tools: EXTERNAL_TOOLS } },
      }
    }
    const params = message.params && typeof message.params === 'object' ? message.params : {}
    const name = text(params.name, 128)
    if (!name) return { status: 200, body: errorBody(id, -32602, 'params.name is required') }
    if (!EXTERNAL_TOOLS.some((tool) => tool.name === name)) {
      return { status: 200, body: toolResult({ ok: false, code: 'not_found', detail: `unknown external commander tool: ${name}` }) }
    }
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}
    let payload
    try {
      payload = await callTool(ctx, name, args)
    } catch (error) {
      payload = { ok: false, code: 'internal_error', detail: String(error?.message || error) }
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: toolResult(payload) } }
  }

  async function handleHttp(req, res) {
    if (!isLoopback(req)) return sendJson(res, 403, errorBody(null, -32001, 'External commander MCP is loopback-only'))
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      return sendJson(res, 405, errorBody(null, -32600, 'method not allowed'))
    }
    const header = req.headers?.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const grant = token ? findGrantByToken(token) : null
    if (!grant || grant.revokedAt) return sendJson(res, 401, errorBody(null, -32001, 'Unauthorized'))
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      return sendJson(res, 400, errorBody(null, -32700, String(error?.message || error)))
    }
    const messages = Array.isArray(body) ? body : [body]
    const results = []
    let lastStatus = 200
    for (const message of messages) {
      const out = await handleMessage(message, grant)
      lastStatus = out.status
      if (out.body !== null) results.push(out.body)
    }
    if (results.length === 0) {
      res.writeHead(204)
      res.end()
      return
    }
    return sendJson(res, Array.isArray(body) ? 200 : lastStatus, Array.isArray(body) ? results : results[0])
  }

  const createGrant = (projectId, input = {}) => {
    const id = text(projectId)
    const project = id ? workspaceStore?.getProject?.(id) : null
    if (!project) return { ok: false, code: 'not_found', detail: 'project not found' }
    const memberId = project.roster?.commander
    if (!memberId) return { ok: false, code: 'invalid', detail: 'project has no commander seat' }
    const displayName = text(input.displayName || input.clientName || '', 64)
    if (!displayName) return { ok: false, code: 'invalid', detail: 'displayName required' }
    const grantId = `ext-${randomUUID().slice(0, 8)}`
    const token = randomBytes(32).toString('base64url')
    const credentialFile = join(credentialDir, `${grantId}.json`)
    try {
      writeAtomic(credentialFile, { version: 1, grantId, projectId: project.projectId, token })
    } catch (error) {
      return { ok: false, code: 'invalid', detail: `failed to write credential file: ${String(error?.message || error)}` }
    }
    const grant = {
      grantId,
      projectId: project.projectId,
      memberId,
      displayName,
      tokenHash: hashToken(token),
      credentialFile,
      createdAt: now(),
    }
    grants.set(grantId, grant)
    try {
      persistGrants()
    } catch (error) {
      grants.delete(grantId)
      try { rmSync(credentialFile, { force: true }) } catch { /* ignore */ }
      return { ok: false, code: 'invalid', detail: `failed to persist grant: ${String(error?.message || error)}` }
    }
    return { ok: true, grant: publicGrant(grant), config: configOf(grant) }
  }

  const listGrants = (projectId) => {
    const id = text(projectId)
    return {
      ok: true,
      projectId: id,
      grants: [...grants.values()]
        .filter((grant) => !id || grant.projectId === id)
        .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
        .map(grantView),
    }
  }

  const revokeGrant = (projectId, grantId) => {
    const id = text(projectId)
    const gid = text(grantId)
    const grant = grants.get(gid)
    if (!grant || grant.projectId !== id) return { ok: false, code: 'not_found', detail: 'external commander grant not found' }
    if (!grant.revokedAt) {
      grant.revokedAt = now()
      try { rmSync(grant.credentialFile, { force: true }) } catch { /* ignore */ }
      persistGrants()
    }
    return { ok: true, grant: publicGrant(grant) }
  }

  const setEndpoints = (next = {}) => {
    endpoints.url = text(next.url) || null
    endpoints.hubFile = text(next.hubFile) || null
    endpoints.stableProxyPath = text(next.stableProxyPath) || null
    return { ...endpoints }
  }

  const hubInfo = () => ({
    url: endpoints.url,
    hubFile: endpoints.hubFile,
    stableProxyPath: endpoints.stableProxyPath,
    protocolVersion: EXTERNAL_MCP_PROTOCOL_VERSION,
    tools: EXTERNAL_TOOLS.map((tool) => tool.name),
  })

  const reset = () => {
    grants.clear()
    requests.clear()
    inflight.clear()
  }

  load()

  return {
    handleHttp,
    handleMessage,
    callTool,
    createGrant,
    listGrants,
    getConfig,
    revokeGrant,
    authorize,
    setEndpoints,
    hubInfo,
    configOf,
    publicGrant,
    reset,
  }
}

export { EXTERNAL_TOOLS }
