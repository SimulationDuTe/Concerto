/**
 * 团队编队（roster）的纯领域校验与能力投影。
 *
 * Phase 1 起 Concerto 是独立桌面工作台，不再生成 DSH preset YAML 与插件 bundle；
 * 这里只保留「团队数据是否可用」的校验，以及成员能力摘要（供桌面端能力徽章与调度判定）。
 *
 * 角色模型：
 * - roleKind：运行时封闭语义，只能是 commander / worker / reviewer。
 * - roleId：用户/插件自定义目录项，开放取值，仅要求非空。
 */

import { validateDispatchLimits } from './dispatch_limits.mjs'

/** 成员来源枚举：决定成员怎么运行 */
export const MEMBER_SOURCE = Object.freeze({
  hosted: 'hosted',     // 平台托管（Phase 1 桌面端不再承载，仅保留数据兼容）
  api: 'api',           // 自定义 OpenAI 兼容 API（baseUrl + apiKey + model）
  external: 'external', // 外部桌面端 Agent：由 Connector 执行
  web: 'web',           // 网页 agent（历史数据，Phase 1 不承载）
})

export const ROLE_KIND = Object.freeze({
  commander: 'commander',
  worker: 'worker',
  reviewer: 'reviewer',
})

/** 投影错误码：UI 与测试据此断言 */
const ERR = Object.freeze({
  invalidTeam: 'invalid_team',
  invalidMember: 'invalid_member',
  duplicateMember: 'duplicate_member',
})

export const TOOL_PROFILE = Object.freeze({
  coding: 'coding',
  readonly: 'readonly',
  none: 'none',
})

const TOOL_PROFILE_VALUES = new Set(Object.values(TOOL_PROFILE))

/**
 * 团队 id 规范化：任意输入 -> kebab-case。
 * 步骤：小写 → 非字母数字转连字符 → 合并连字符 → 去首尾 → 空/超长返回 null。
 */
export function normalizeTeamId(rawId) {
  const id = String(rawId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (id === '') return null
  if (id.length > 64) return null
  return id
}

export function resolveMemberToolProfile(member) {
  if (member && typeof member.toolProfile === 'string' && TOOL_PROFILE_VALUES.has(member.toolProfile)) {
    return member.toolProfile
  }
  if (member?.roleKind === ROLE_KIND.commander) return TOOL_PROFILE.none
  if (member?.source === MEMBER_SOURCE.hosted) {
    return member?.roleKind === ROLE_KIND.reviewer ? TOOL_PROFILE.readonly : TOOL_PROFILE.coding
  }
  return TOOL_PROFILE.coding
}

/**
 * 成员能力摘要：桌面端只认外部 Agent（Connector 执行）与自定义 API。
 * 不再返回 DSH 工具插件名——那些属于已退役的旧插件宿主。
 */
export function expectedCapabilitiesForMember(member) {
  const source = member?.source === MEMBER_SOURCE.hosted
    ? MEMBER_SOURCE.hosted
    : (member?.source === MEMBER_SOURCE.api ? MEMBER_SOURCE.api : MEMBER_SOURCE.external)
  const profile = resolveMemberToolProfile(member)
  if (source === MEMBER_SOURCE.external) {
    return {
      source,
      connector: member?.connector ?? null,
      profile: 'external',
      coordinatorOnly: false,
      fileRead: true,
      fileWrite: true,
      fileEdit: true,
      search: true,
      shell: true,
      instructions: false,
    }
  }
  if (source === MEMBER_SOURCE.api) {
    return {
      source,
      connector: null,
      profile,
      coordinatorOnly: profile === TOOL_PROFILE.none,
      fileRead: true,
      fileWrite: profile !== TOOL_PROFILE.readonly && profile !== TOOL_PROFILE.none,
      fileEdit: profile !== TOOL_PROFILE.readonly && profile !== TOOL_PROFILE.none,
      search: profile !== TOOL_PROFILE.none,
      shell: false,
      instructions: true,
    }
  }
  return {
    source,
    connector: null,
    profile,
    coordinatorOnly: profile === TOOL_PROFILE.none,
    fileRead: profile !== TOOL_PROFILE.none,
    fileWrite: profile === TOOL_PROFILE.coding,
    fileEdit: profile === TOOL_PROFILE.coding,
    search: profile !== TOOL_PROFILE.none,
    shell: profile === TOOL_PROFILE.coding,
    instructions: false,
  }
}

const REQUIRED_VIEW_STRING_RE = /^(table|checklist|mindmap|diagram|board|html):([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$/
const REQUIRED_VIEW_TYPES = new Set(['table', 'checklist', 'mindmap', 'diagram', 'board', 'html'])
const REQUIRED_VIEW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

function validateTeamRequiredViews(rawList, errors) {
  if (rawList === undefined) return
  if (!Array.isArray(rawList)) {
    errors.push({ code: ERR.invalidTeam, detail: 'team.requiredViews must be an array' })
    return
  }
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (typeof item === 'string') {
      if (!REQUIRED_VIEW_STRING_RE.test(item.trim())) {
        errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}] must match (table|checklist|mindmap|diagram|board|html):<id>` })
      }
      continue
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}] must be a string or object` })
      continue
    }
    if (typeof item.type !== 'string' || !REQUIRED_VIEW_TYPES.has(item.type)) {
      errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}].type is invalid` })
      continue
    }
    if (typeof item.id !== 'string' || !REQUIRED_VIEW_ID_RE.test(item.id)) {
      errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}].id is invalid` })
      continue
    }
    if (item.title !== undefined && (typeof item.title !== 'string' || item.title.trim() === '')) {
      errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}].title must be a non-empty string` })
    }
    if (item.requiredForAcceptance !== undefined && typeof item.requiredForAcceptance !== 'boolean') {
      errors.push({ code: ERR.invalidTeam, detail: `team.requiredViews[${i}].requiredForAcceptance must be boolean` })
    }
  }
}

/**
 * 校验一份团队编队数据，返回规范化后的团队 id 与错误明细。
 *
 * 校验顺序与历史实现保持一致（结构 → 成员基础 → 角色语义），
 * 这样既有的持久化团队数据与错误提示都不需要迁移。
 *
 * @param {object} team
 * @returns {{ok:true, team:{id:string}} | {ok:false, errors:{code:string, detail:string}[]}}
 */
export function validateTeamProfile(team) {
  const errors = []

  const teamId = normalizeTeamId(team?.id)
  if (!teamId) errors.push({ code: ERR.invalidTeam, detail: `team id ${JSON.stringify(team?.id)} is not usable` })
  if (typeof team?.name !== 'string' || team.name.trim() === '') {
    errors.push({ code: ERR.invalidTeam, detail: 'team name is required' })
  }
  if (team?.objective !== undefined && (typeof team.objective !== 'string' || team.objective.trim() === '')) {
    errors.push({ code: ERR.invalidTeam, detail: 'team.objective must be a non-empty string when provided' })
  }
  validateTeamRequiredViews(team?.requiredViews, errors)
  if (team?.policyRequiresReview !== undefined && typeof team.policyRequiresReview !== 'boolean') {
    errors.push({ code: ERR.invalidTeam, detail: 'policyRequiresReview must be a boolean' })
  }
  if (team?.dispatchLimits !== undefined) {
    const checked = validateDispatchLimits(team.dispatchLimits)
    if (!checked.ok) errors.push({ code: ERR.invalidTeam, detail: checked.detail })
  }
  if (team?.verificationCommand !== undefined) {
    if (typeof team.verificationCommand !== 'string' || team.verificationCommand.length > 400) {
      errors.push({ code: ERR.invalidTeam, detail: 'verificationCommand must be a string up to 400 chars' })
    }
  }
  if (team?.verificationTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(team.verificationTimeoutMs) || team.verificationTimeoutMs < 1000 || team.verificationTimeoutMs > 600000) {
      errors.push({ code: ERR.invalidTeam, detail: 'verificationTimeoutMs must be an integer between 1000 and 600000' })
    }
  }
  if (!team?.commander || !team.commander.id) {
    errors.push({ code: ERR.invalidTeam, detail: 'commander is required' })
  }
  if (!Array.isArray(team?.members)) {
    errors.push({ code: ERR.invalidTeam, detail: 'members must be an array' })
  }
  if (errors.length > 0) return { ok: false, errors }

  for (const m of [team.commander, ...team.members]) {
    if (m?.toolProfile !== undefined && (typeof m.toolProfile !== 'string' || !TOOL_PROFILE_VALUES.has(m.toolProfile))) {
      errors.push({ code: ERR.invalidMember, detail: `member "${m?.id ?? ''}" toolProfile must be coding, readonly, or none` })
    }
  }

  const seen = new Set()
  for (const m of [team.commander, ...team.members]) {
    if (!m?.id) {
      errors.push({ code: ERR.invalidMember, detail: 'member id is required' })
      continue
    }
    if (seen.has(m.id)) errors.push({ code: ERR.duplicateMember, detail: m.id })
    seen.add(m.id)

    const knownSources = [MEMBER_SOURCE.hosted, MEMBER_SOURCE.api, MEMBER_SOURCE.external]
    if (!knownSources.includes(m.source)) {
      errors.push({ code: ERR.invalidMember, detail: `${m.id}: unknown or unsupported source ${m.source}` })
    } else if (m.source === MEMBER_SOURCE.api) {
      if (typeof m.baseUrl !== 'string' || !/^https?:\/\/\S+/.test(m.baseUrl.trim())) {
        errors.push({ code: ERR.invalidMember, detail: `${m.id}: valid http(s) baseUrl is required for api` })
      }
      if (typeof m.model !== 'string' || m.model.trim() === '') {
        errors.push({ code: ERR.invalidMember, detail: `${m.id}: model is required for api` })
      }
    } else if (m.source !== MEMBER_SOURCE.hosted && (typeof m.connector !== 'string' || m.connector.trim() === '')) {
      errors.push({ code: ERR.invalidMember, detail: `${m.id}: connector is required for ${m.source}` })
    } else if (m.source === MEMBER_SOURCE.external && typeof m.connector === 'string' && m.connector.trim().startsWith('web-')) {
      errors.push({ code: ERR.invalidMember, detail: `${m.id}: web connector is not supported` })
    }
  }

  for (const m of team.members) {
    if (!m?.id) continue
    if (![ROLE_KIND.worker, ROLE_KIND.reviewer].includes(m.roleKind)) {
      errors.push({
        code: ERR.invalidMember,
        detail: `${m.id}: roleKind must be 'worker' or 'reviewer', got ${JSON.stringify(m.roleKind)}`,
      })
    }
    if ('roleId' in m && (typeof m.roleId !== 'string' || m.roleId.trim() === '')) {
      errors.push({ code: ERR.invalidMember, detail: `${m.id}: roleId must be a non-empty string when present` })
    }
  }
  if (errors.length > 0) return { ok: false, errors }

  return { ok: true, team: { id: teamId } }
}
