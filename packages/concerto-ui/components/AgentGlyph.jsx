import React from 'react'
import { MemberGlyph } from './MemberSprite.js'

const AVATAR_COLORS = new Map([
  ['codex', 'var(--cc-fb-member-1)'],
  ['claude-desktop', 'var(--cc-fb-member-4)'],
  ['opencode', 'var(--cc-fb-member-3)'],
  ['antigravity', 'var(--cc-fb-member-2)'],
  ['gemini', 'var(--cc-fb-member-5)'],
])

export const ROLE_AVATARS = {
  idea: { name: '灵感 · 金色', color: 'var(--cc-fb-member-3)', roleKind: 'worker' },
  design: { name: '设计 · 粉色', color: 'var(--cc-fb-member-4)', roleKind: 'worker' },
  engineering: { name: '工程 · 蓝色', color: 'var(--cc-fb-member-1)', roleKind: 'worker' },
  review: { name: '审查 · 绿色', color: 'var(--cc-fb-member-2)', roleKind: 'reviewer' },
  coordinator: { name: '协调 · 紫色', color: 'var(--cc-fb-member-5)', roleKind: 'commander' },
}

/** 目录 Agent 的小头像：复用 MemberGlyph 的乐团造型，不额外引入图形资源。 */
export function AgentGlyph({ agentId, avatar, roleKind, connector, size = 32, state = 'idle' }) {
  const style = ROLE_AVATARS[avatar]
  return (
    <MemberGlyph
      member={{ id: agentId, roleKind: roleKind || style?.roleKind, connector, color: style?.color ?? AVATAR_COLORS.get(agentId), source: 'external' }}
      state={state}
      size={size}
    />
  )
}

export default AgentGlyph
