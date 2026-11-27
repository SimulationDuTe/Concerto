/**
 * 团队配置、configVersion CAS 和写入回执。
 * 设计：§7.7。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { presetRowFromTeam } from './projection/team_preset.mjs'
import { fail } from './http.mjs'

const reject = (status, code, detail, extra) => ({ ok: false, status, body: { code, detail, ...extra } })
const saved = (body) => ({ ok: true, status: 200, body })

const ENV_API_KEY_RE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/

function isEnvApiKeyRef(value) {
  return typeof value === 'string' && ENV_API_KEY_RE.test(value.trim())
}

function maskApiKeyHint(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s) return ''
  if (s.length <= 8) return '••••'
  return `${s.slice(0, 3)}…${s.slice(-4)}`
}

function secretKey(teamId, memberId) {
  return `${teamId}::${memberId}`
}

function deriveSecretsPath(statePath) {
  if (!statePath) return ''
  return /\.json$/i.test(statePath)
    ? statePath.replace(/\.json$/i, '.secrets.json')
    : `${statePath}.secrets.json`
}

function sanitizeApiParticipant(teamId, rawParticipant, prevParticipant, prevSecrets, nextSecrets, fallbackId) {
  if (!rawParticipant || typeof rawParticipant !== 'object') return rawParticipant
  const memberId = (typeof rawParticipant.id === 'string' && rawParticipant.id.trim()) || fallbackId
  const key = secretKey(teamId, memberId)
  const clean = structuredClone(rawParticipant)
  const rawApiKey = typeof clean.apiKey === 'string' ? clean.apiKey.trim() : ''
  const rawApiKeyRef = typeof clean.apiKeyRef === 'string' ? clean.apiKeyRef.trim() : ''
  const clearApiKey = clean.clearApiKey === true
  delete clean.apiKey
  delete clean.clearApiKey

  if (clean.source !== 'api') {
    nextSecrets.delete(key)
    delete clean.apiKeyRef
    delete clean.hasApiKey
    delete clean.apiKeyHint
    return clean
  }

  if (clearApiKey) {
    nextSecrets.delete(key)
    delete clean.apiKeyRef
    clean.hasApiKey = false
    delete clean.apiKeyHint
    return clean
  }

  if (isEnvApiKeyRef(rawApiKey)) {
    nextSecrets.delete(key)
    clean.apiKeyRef = rawApiKey
    clean.hasApiKey = true
    delete clean.apiKeyHint
    return clean
  }

  if (rawApiKey) {
    nextSecrets.set(key, rawApiKey)
    delete clean.apiKeyRef
    clean.hasApiKey = true
    clean.apiKeyHint = maskApiKeyHint(rawApiKey)
    return clean
  }

  if (isEnvApiKeyRef(rawApiKeyRef)) {
    nextSecrets.delete(key)
    clean.apiKeyRef = rawApiKeyRef
    clean.hasApiKey = true
    delete clean.apiKeyHint
    return clean
  }

  const existingSecret = prevSecrets.get(key)
  if (existingSecret) {
    nextSecrets.set(key, existingSecret)
    delete clean.apiKeyRef
    clean.hasApiKey = true
    clean.apiKeyHint = maskApiKeyHint(existingSecret)
    return clean
  }

  if (prevParticipant?.source === 'api' && isEnvApiKeyRef(prevParticipant.apiKeyRef)) {
    clean.apiKeyRef = prevParticipant.apiKeyRef.trim()
    clean.hasApiKey = true
    delete clean.apiKeyHint
    return clean
  }

  delete clean.apiKeyRef
  clean.hasApiKey = false
  delete clean.apiKeyHint
  return clean
}

function sanitizeTeamRecord(teamId, rawTeam, prevTeam, prevSecrets, nextSecrets) {
  const clean = structuredClone(rawTeam)
  clean.id = teamId
  const activeSecretKeys = new Set()

  if (clean.commander && typeof clean.commander === 'object') {
    const cmdId = (typeof clean.commander.id === 'string' && clean.commander.id.trim()) || 'commander'
    clean.commander = sanitizeApiParticipant(teamId, clean.commander, prevTeam?.commander, prevSecrets, nextSecrets, cmdId)
    if (clean.commander.source === 'api' && nextSecrets.has(secretKey(teamId, cmdId))) {
      activeSecretKeys.add(secretKey(teamId, cmdId))
    }
  }

  if (Array.isArray(clean.members)) {
    const prevById = new Map((prevTeam?.members ?? []).map((m) => [m?.id, m]))
    clean.members = clean.members.map((m, idx) => {
      const mId = (typeof m?.id === 'string' && m.id.trim()) || `member-${idx + 1}`
      const sanitized = sanitizeApiParticipant(teamId, m, prevById.get(mId), prevSecrets, nextSecrets, mId)
      if (sanitized?.source === 'api' && nextSecrets.has(secretKey(teamId, mId))) {
        activeSecretKeys.add(secretKey(teamId, mId))
      }
      return sanitized
    })
  }

  // Drop secrets belonging to removed or non-API members of this team
  const prefix = `${teamId}::`
  for (const k of [...nextSecrets.keys()]) {
    if (k.startsWith(prefix) && !activeSecretKeys.has(k)) {
      nextSecrets.delete(k)
    }
  }
  return clean
}

function secretsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false
  }
  return true
}

function versionConflict(expected, current) {
  return reject(409, 'conflict', `expected ${expected}, current ${current}`, { currentConfigVersion: current })
}

export function createTeamStore({ maxTeams = 64, statePath = '' } = {}) {
  const secretsPath = deriveSecretsPath(statePath)
  let state = { teams: new Map(), deletedVersions: new Map(), requests: new Map(), secrets: new Map() }

  if (secretsPath) {
    try {
      const parsedSecrets = JSON.parse(readFileSync(secretsPath, 'utf8'))
      if (parsedSecrets && typeof parsedSecrets === 'object' && !Array.isArray(parsedSecrets)) {
        for (const [k, v] of Object.entries(parsedSecrets)) {
          if (typeof v === 'string' && v.trim()) state.secrets.set(k, v.trim())
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load Concerto team secrets', { cause: error })
    }
  }

  if (statePath) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      if (!Array.isArray(parsed.teams)) throw new Error('teams must be an array')
      const migratedSecrets = new Map(state.secrets)
      const teams = new Map()
      for (const record of parsed.teams) {
        const sanitizedTeam = sanitizeTeamRecord(record.id, record.team, null, state.secrets, migratedSecrets)
        teams.set(record.id, { ...record, team: sanitizedTeam })
      }
      state = {
        teams,
        deletedVersions: new Map(parsed.deletedVersions ?? []),
        requests: new Map(parsed.requests ?? []),
        secrets: migratedSecrets,
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load Concerto team configuration', { cause: error })
    }
  }

  function write(requestId, content, change) {
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim())) {
      return reject(400, 'invalid', 'requestId must be a non-empty string')
    }
    const hash = requestId === undefined ? null : createHash('sha256').update(JSON.stringify(content)).digest('hex')
    const previous = state.requests.get(requestId)
    if (previous) {
      return previous.hash === hash ? saved({ ...previous.body, replayed: true })
        : reject(409, 'conflict', 'idempotency_conflict')
    }

    const next = {
      teams: new Map(state.teams),
      deletedVersions: new Map(state.deletedVersions),
      requests: new Map(state.requests),
      secrets: new Map(state.secrets),
    }
    const result = change(next)
    if (!result.ok) return result
    const body = { ...result.body, persisted: Boolean(statePath) }
    if (requestId !== undefined) next.requests.set(requestId, { hash, body: { ...body } })
    if (statePath) {
      try {
        mkdirSync(dirname(statePath), { recursive: true })
        const tmp = `${statePath}.tmp`
        writeFileSync(tmp, JSON.stringify({
          teams: [...next.teams.values()],
          deletedVersions: [...next.deletedVersions],
          requests: [...next.requests],
        }, null, 2), 'utf8')
        renameSync(tmp, statePath)

        if (secretsPath && (!secretsEqual(state.secrets, next.secrets) || (next.secrets.size > 0 && !existsSync(secretsPath)))) {
          const secretsTmp = `${secretsPath}.tmp`
          writeFileSync(secretsTmp, JSON.stringify(Object.fromEntries(next.secrets), null, 2), { encoding: 'utf8', mode: 0o600 })
          renameSync(secretsTmp, secretsPath)
        }
      } catch (error) {
        return reject(500, 'precondition_failed', `Cannot persist Concerto team configuration: ${error.message}`)
      }
    }
    state = next
    return saved(body)
  }

  function listTeams() {
    return [...state.teams.values()].map((record) => ({
      id: record.id, name: record.name, configVersion: record.version, memberCount: 1 + record.team.members.length,
    }))
  }

  function saveTeam(input) {
    if (!input || typeof input !== 'object') return reject(400, 'invalid', 'body must be an object')
    const { requestId, team, expectedConfigVersion } = input
    return write(requestId, ['save', team, expectedConfigVersion], (next) => {
      if (expectedConfigVersion !== undefined && (!Number.isSafeInteger(expectedConfigVersion) || expectedConfigVersion < 0)) {
        return reject(400, 'invalid', 'expectedConfigVersion must be a non-negative integer')
      }
      const built = presetRowFromTeam(team)
      if (!built.ok) {
        const detail = built.errors.map((error) => error.detail).filter(Boolean).join(' | ')
        return reject(400, 'invalid', detail || 'invalid team configuration', { details: built.errors })
      }
      const id = built.row.config.id
      const prevRecord = next.teams.get(id)
      const current = prevRecord?.version ?? 0
      const expected = expectedConfigVersion ?? 0
      if (expected !== current) return versionConflict(expected, current)
      if (current === 0 && next.teams.size >= maxTeams) return reject(400, 'invalid', `at most ${maxTeams} teams`)

      // Reusing a deleted ID must not make a stale form match the new team.
      const version = (current || next.deletedVersions.get(id) || 0) + 1
      const storedTeam = sanitizeTeamRecord(id, team, prevRecord?.team ?? null, state.secrets, next.secrets)
      next.teams.set(id, { id, name: team.name, version, team: storedTeam })
      next.deletedVersions.delete(id)
      return saved({ teamId: id, configVersion: version })
    })
  }

  function deleteTeam(input) {
    const { teamId, expectedConfigVersion, requestId } = input ?? {}
    if (typeof teamId !== 'string' || !teamId.trim() || !Number.isSafeInteger(expectedConfigVersion) || expectedConfigVersion < 1) {
      return reject(400, 'invalid', 'teamId and a positive expectedConfigVersion are required')
    }
    return write(requestId, ['delete', teamId, expectedConfigVersion], (next) => {
      const current = next.teams.get(teamId)?.version
      if (current === undefined) return reject(404, 'not_found', `team "${teamId}" not found`)
      if (current !== expectedConfigVersion) return versionConflict(expectedConfigVersion, current)
      next.teams.delete(teamId)
      next.deletedVersions.set(teamId, current)
      const prefix = `${teamId}::`
      for (const k of [...next.secrets.keys()]) {
        if (k.startsWith(prefix)) next.secrets.delete(k)
      }
      return saved({ teamId, deleted: true, configVersion: current })
    })
  }

  function getTeam(id) {
    const rec = state.teams.get(id)
    return rec ? structuredClone(rec) : null
  }

  /** 仅限宿主内部执行/探针解析密钥，严禁透传至 HTTP 读模型或 Preset YAML。 */
  function resolveApiKey(teamId, member) {
    const rawKey = typeof member?.apiKey === 'string' ? member.apiKey.trim() : ''
    if (rawKey) {
      const match = ENV_API_KEY_RE.exec(rawKey)
      return match ? String(process.env[match[1]] ?? '').trim() : rawKey
    }
    const ref = typeof member?.apiKeyRef === 'string' ? member.apiKeyRef.trim() : ''
    if (ref) {
      const match = ENV_API_KEY_RE.exec(ref)
      if (match) return String(process.env[match[1]] ?? '').trim()
    }
    const tid = typeof teamId === 'string' ? teamId.trim() : ''
    const mid = typeof member === 'string'
      ? member.trim()
      : (typeof member?.id === 'string' && member.id.trim() ? member.id.trim() : (typeof member?.memberId === 'string' ? member.memberId.trim() : ''))
    if (!tid || !mid) return ''
    const savedKey = state.secrets.get(secretKey(tid, mid))
    if (savedKey) return savedKey
    const team = state.teams.get(tid)?.team
    const savedMember = team?.commander?.id === mid
      ? team.commander
      : (team?.members ?? []).find((m) => m?.id === mid)
    if (savedMember?.apiKeyRef) {
      const match = ENV_API_KEY_RE.exec(savedMember.apiKeyRef.trim())
      if (match) return String(process.env[match[1]] ?? '').trim()
    }
    return ''
  }

  /** 供 Preset 生成读取保存的配置。 */
  function allTeams() {
    return [...state.teams.values()].map((record) => structuredClone(record.team))
  }

  function getSnapshot() {
    return fail('not_found', 'team session not implemented yet')
  }

  return { listTeams, saveTeam, deleteTeam, getTeam, resolveApiKey, getSnapshot, allTeams }
}
