import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeTeamId,
  validateTeamProfile,
  expectedCapabilitiesForMember,
  resolveMemberToolProfile,
} from '../packages/concerto-core/domain/team_profile.mjs'

const team = {
  id: 'Team Alpha',
  name: 'Alpha',
  commander: { id: 'codex', source: 'external', connector: 'codex' },
  members: [
    { id: 'claude-desktop', roleKind: 'worker', source: 'external', connector: 'claude' },
    { id: 'reviewer-1', roleKind: 'reviewer', source: 'external', connector: 'antigravity' },
  ],
}

const codes = (result) => result.errors.map((error) => error.code)

test('normalizeTeamId', () => {
  assert.equal(normalizeTeamId('Team Alpha'), 'team-alpha')
  assert.equal(normalizeTeamId('  A__B!! '), 'a-b')
  assert.equal(normalizeTeamId('!!!'), null)
})

test('team profile: a well-formed desktop roster passes and normalizes the id', () => {
  const result = validateTeamProfile(team)
  assert.equal(result.ok, true)
  assert.equal(result.team.id, 'team-alpha')
})

test('team profile: external member requires a connector', () => {
  const bad = { ...team, members: [{ id: 'm9', roleKind: 'worker', source: 'external' }] }
  const result = validateTeamProfile(bad)
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('invalid_member'))
})

test('team profile: unknown roleKind is rejected', () => {
  const bad = { ...team, members: [{ id: 'm9', roleKind: 'planner', source: 'external', connector: 'codex' }] }
  const result = validateTeamProfile(bad)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].detail, /roleKind/)
})

test('team profile: duplicate member id is rejected', () => {
  const bad = { ...team, members: [{ id: 'codex', roleKind: 'worker', source: 'external', connector: 'codex' }] }
  const result = validateTeamProfile(bad)
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('duplicate_member'))
})

test('team profile: api member needs baseUrl and model', () => {
  const bad = { ...team, members: [{ id: 'api-1', roleKind: 'worker', source: 'api' }] }
  const result = validateTeamProfile(bad)
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /baseUrl/.test(error.detail)))

  const good = validateTeamProfile({
    ...team,
    members: [{ id: 'api-1', roleKind: 'worker', source: 'api', baseUrl: 'https://api.example.com/v1', model: 'm' }],
  })
  assert.equal(good.ok, true)
})

test('team profile: web source and web-* connectors are rejected', () => {
  const badWebSource = validateTeamProfile({ ...team, commander: { id: 'c1', source: 'web', connector: 'web-chatgpt' } })
  assert.equal(badWebSource.ok, false)
  assert.equal(badWebSource.errors[0].code, 'invalid_member')

  const badWebConnector = validateTeamProfile({ ...team, commander: { id: 'c1', source: 'external', connector: 'web-gemini' } })
  assert.equal(badWebConnector.ok, false)
  assert.equal(badWebConnector.errors[0].code, 'invalid_member')
})

test('team profile: commander and members are required', () => {
  const noCommander = validateTeamProfile({ id: 'x', name: 'X', members: [] })
  assert.equal(noCommander.ok, false)
  assert.ok(noCommander.errors.some((error) => /commander/.test(error.detail)))

  const noMembers = validateTeamProfile({ id: 'x', name: 'X', commander: team.commander })
  assert.equal(noMembers.ok, false)
  assert.ok(noMembers.errors.some((error) => /members/.test(error.detail)))
})

test('capabilities: external members are coding-capable, api follows toolProfile', () => {
  const external = expectedCapabilitiesForMember({ source: 'external', connector: 'codex', roleKind: 'worker' })
  assert.equal(external.fileWrite, true)
  assert.equal(external.shell, true)

  const readonlyApi = expectedCapabilitiesForMember({ source: 'api', toolProfile: 'readonly', baseUrl: 'x', model: 'm' })
  assert.equal(readonlyApi.fileRead, true)
  assert.equal(readonlyApi.fileWrite, false)

  assert.equal(resolveMemberToolProfile({ roleKind: 'commander', source: 'external' }), 'none')
  assert.equal(resolveMemberToolProfile({ roleKind: 'worker', source: 'external' }), 'coding')
})
