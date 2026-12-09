const fail = (code, detail) => ({ ok: false, code, detail })

// Offsets use JavaScript string indices, matching the desktop textarea.
export function resolveProjectMentions(text, mentions, agents) {
  if (mentions == null) return { ok: true, mentions: [] }
  if (!Array.isArray(mentions) || mentions.length > 16) return fail('invalid', '一次最多点名 16 个角色。')
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const accepted = []
  for (const mention of mentions) {
    const { id, label, start, end } = mention ?? {}
    if (typeof label !== 'string' || !label || label.length > 80 || /[\r\n]/.test(label)
      || !Number.isInteger(start) || !Number.isInteger(end) || start < (accepted.at(-1)?.end ?? 0)
      || end > text.length || text.slice(start, end) !== `@${label}`) {
      return fail('invalid', '点名位置与当前消息不匹配，请重新选择该角色。')
    }
    const agent = byId.get(id)
    if (!agent) return fail('not_found', `「${label}」不可用，请重新选择角色。`)
    accepted.push({ id, label, name: agent.name, start, end })
  }
  return { ok: true, mentions: accepted }
}

export function projectMentionInstructions(mentions) {
  if (!mentions.length) return ''
  return [
    'The user selected these Concerto participant IDs in this message. Use the exact IDs in collaboration tools.',
    'A mention marks identity only. Understand the requested action and dependency order before consulting, delegating or reviewing.',
    ...mentions.map(({ label, id }) => `@${label} → ${id}`),
  ].join('\n')
}
