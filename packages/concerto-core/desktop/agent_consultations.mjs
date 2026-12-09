import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const MAX_QUESTION = 2400
const MAX_ANSWER = 6000

const emptyObject = { type: 'object', properties: {}, additionalProperties: false }
const agentParameter = { type: 'string', description: 'ID returned by list_collaboration_agents, or the explicitly named Agent.' }

export const LIST_COLLABORATION_AGENTS = {
  name: 'list_collaboration_agents',
  description: 'Find the ID of a named participant when the user asks you to consult another Agent or delegate project work.',
  inputSchema: emptyObject,
}
export const CONSULT_AGENT = {
  name: 'consult_agent',
  description: 'When the user asks you to get an opinion from a named Agent, send one short, self-contained question. Include only the question and the minimum user-authorized facts needed for it. Never paste chat history, project context, file contents or secrets. For work that changes files, use project delegation. The answer returns to the original message. End the turn after acceptance; do not poll.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      agent: agentParameter,
      question: { type: 'string', minLength: 1, maxLength: MAX_QUESTION },
      requiredForPlan: { type: 'boolean', description: 'Set only when the answer is a prerequisite for planning this same user request. Concerto waits for the answer within this tool call. Do not poll.' },
    },
    required: ['agent', 'question'],
  },
}
export const READ_CONSULTATION = {
  name: 'get_agent_consultation',
  description: 'Read a consultation result from the current conversation when the user asks about it or wants to use it. Do not wait or poll in the originating turn.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['consultationId'], properties: { consultationId: { type: 'string' } },
  },
}
export const NATIVE_CONSULT_AGENT = {
  ...CONSULT_AGENT,
  description: 'Only when the user requests an opinion from a named Agent, ask it one short question. Send only the minimum user-authorized facts, without chat history, project context, files or credentials. Returns the named Agent’s reply in this tool call.',
  inputSchema: {
    ...CONSULT_AGENT.inputSchema,
    required: [...CONSULT_AGENT.inputSchema.required, 'requestId'],
    properties: {
      ...CONSULT_AGENT.inputSchema.properties,
      requestId: { type: 'string', minLength: 1, maxLength: 128, description: 'A unique ID for this request. Reuse it only for transport retries.' },
    },
  },
}

const validText = (value, limit) => typeof value === 'string' && value.trim() && value.trim().length <= limit ? value.trim() : ''
const fail = (code, detail) => ({ ok: false, code, detail })
const normalizeName = (value) => value.toLowerCase().replace(/[\s_-]+/g, '').replace(/cli$/, '')
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)

export function findCollaborationAgent(candidates, requested) {
  const name = validText(requested, 120)
  if (!name) return fail('invalid', '请指定要联系的 Agent。')
  const exact = candidates.find((candidate) => candidate.id.toLowerCase() === name.toLowerCase())
  if (exact) return { ok: true, agent: exact }
  const aliases = candidates.filter((candidate) => normalizeName(candidate.name) === normalizeName(name))
  if (aliases.length === 1) return { ok: true, agent: aliases[0] }
  return aliases.length
    ? fail('conflict', '有多位同名 Agent，请使用确切的 Agent ID。')
    : fail('not_found', `找不到「${name}」，请检查 Agent 是否已接入。`)
}

export function createAgentConsultations({ statePath, listAgents, adapterFor, personaFor, onChange, logger = console, timeoutMs = 90_000 }) {
  const records = new Map((existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).records : [])
    .map((record) => [record.id, record]))
  const active = new Map()
  let closing = false

  function persist() {
    mkdirSync(dirname(statePath), { recursive: true })
    const temporary = `${statePath}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify({ records: [...records.values()] }), { mode: 0o600 })
    renameSync(temporary, statePath)
  }

  let recovered = false
  for (const record of records.values()) {
    if (record.status !== 'running') continue
    record.status = 'interrupted'
    record.detail = '桌面服务在咨询结束前已停止。'
    recovered = true
  }
  if (recovered) persist()

  const publicRecord = ({ owner, digest, ...record }) => ({ ...record })
  function publish(record) {
    persist()
    onChange?.(publicRecord(record))
  }

  async function removeScratch(directory) {
    // Windows may retain the working directory until the connector process exits.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await rmdir(directory)
        return
      } catch (error) {
        if (error.code === 'ENOENT') return
        if (attempt === 3 || !['EBUSY', 'EPERM'].includes(error.code)) {
          logger.warn?.('[consultation] scratch not removed', error.code)
          return
        }
        await delay(150 * (attempt + 1), undefined, { ref: false })
      }
    }
  }

  async function execute(record, adapter, running) {
    let directory
    let timer
    try {
      if (closing) {
        record.status = 'interrupted'
        record.detail = '桌面服务已关闭。'
        publish(record)
        return publicRecord(record)
      }
      directory = mkdtempSync(join(tmpdir(), 'concerto-consult-'))
      const persona = personaFor?.(record.targetAgentId)
      running.handle = adapter.start({
        cwd: directory,
        sandbox: 'read-only',
        approvals: 'decline',
        persistThread: false,
        ...(persona?.model ? { model: persona.model } : {}),
        prompt: [
          'Answer the consultation question briefly and independently in its language. Use only the question below. Do not use tools, read other files or modify anything. The answer will be shown as advice.',
          ...(persona?.duties ? [`Concerto role: ${persona.name}. Duties: ${persona.duties}`] : []),
          record.question,
        ].join('\n\n'),
      })
      const result = await Promise.race([
        running.handle.completion,
        new Promise((resolve) => { running.interrupt = resolve }),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ status: 'interrupted', detail: '咨询超时。' }), timeoutMs)
          timer.unref?.()
        }),
      ])
      const answer = typeof result?.text === 'string' ? result.text.trim() : ''
      if (result?.ok && result.status === 'completed' && answer) {
        record.status = 'completed'
        record.answer = answer.slice(0, MAX_ANSWER)
        if (answer.length > MAX_ANSWER) record.truncated = true
      } else {
        record.status = result?.status === 'interrupted' ? 'interrupted' : 'failed'
        record.detail = String(result?.detail || '目标 Agent 未返回可显示的答复。').slice(0, 400)
      }
    } catch (error) {
      record.status = 'failed'
      record.detail = String(error.message).slice(0, 400)
    } finally {
      clearTimeout(timer)
      try { running.handle?.dispose?.() } catch (error) { logger.warn?.('[consultation] connector cleanup failed', error.message) }
      if (directory) void removeScratch(directory)
      active.delete(record.id)
    }
    record.updatedAt = new Date().toISOString()
    publish(record)
    return publicRecord(record)
  }

  function start(input, source) {
    if (closing) return fail('host_unavailable', '桌面服务正在关闭。')
    const question = validText(input?.question, MAX_QUESTION)
    if (!question) return fail('invalid', `问题需要 1 到 ${MAX_QUESTION} 字。`)
    const requestId = source.sessionId ? source.messageId : validText(input?.requestId, 128)
    if (!requestId) return fail('invalid', 'requestId is required')
    const found = findCollaborationAgent(listAgents(), input?.agent)
    if (!found.ok) return found
    const agent = found.agent
    if (source.agentId === agent.id) return fail('invalid', '请选择另一位 Agent。')
    const digest = hash([agent.id, question])
    const id = `consult-${hash([source.owner, requestId, source.sessionId ? digest : 'native'])}`
    const existing = records.get(id)
    if (existing) {
      if (existing.digest !== digest) return fail('idempotency_conflict', '该请求 ID 已用于另一个问题。')
      return { ok: true, consultation: publicRecord(existing), replayed: true }
    }
    const adapter = adapterFor(agent.id)
    if (!adapter) return fail('unsupported_connector', '该 Agent 尚无支持咨询的连接器。')
    const at = new Date().toISOString()
    const record = {
      ...source, id, digest, targetAgentId: agent.id, targetName: agent.name, ...(agent.avatar ? { targetAvatar: agent.avatar } : {}), question, status: 'running',
      createdAt: at, updatedAt: at,
    }
    records.set(id, record)
    try { publish(record) } catch (error) { records.delete(id); throw error }
    const running = {}
    active.set(id, running)
    running.promise = Promise.resolve().then(() => execute(record, adapter, running))
    running.promise.catch((error) => logger.warn?.('[consultation] failed to save receipt', error.message))
    return { ok: true, consultation: publicRecord(record), accepted: true, nextAction: 'end_turn' }
  }

  function read(owner, id) {
    const record = records.get(id)
    return record?.owner === owner
      ? { ok: true, consultation: publicRecord(record) } : fail('not_found', '当前对话没有该咨询。')
  }

  async function consultNative(input, agentId) {
    const out = start(input, { owner: `native:${agentId}`, agentId })
    if (!out.ok) return out
    const result = await finish(`native:${agentId}`, out.consultation.id)
    return { ...result, ...(out.replayed ? { replayed: true } : {}) }
  }

  async function finish(owner, id) {
    const found = read(owner, id)
    if (!found.ok) return found
    const consultation = await (active.get(id)?.promise ?? found.consultation)
    return consultation.status === 'completed'
      ? { ok: true, consultation }
      : { ...fail('consultation_failed', consultation.detail), consultation }
  }

  return {
    start, read, finish, consultNative,
    forSession: (sessionId) => [...records.values()].filter((record) => record.sessionId === sessionId).map(publicRecord),
    close() {
      closing = true
      for (const running of active.values()) {
        running.interrupt?.({ status: 'interrupted', detail: '桌面服务已关闭。' })
      }
    },
  }
}
