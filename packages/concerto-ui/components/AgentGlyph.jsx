import React from 'react'
import { MemberGlyph } from './MemberSprite.js'

/** 目录 Agent 的小头像：复用 MemberGlyph 的乐团造型，不额外引入图形资源。 */
export function AgentGlyph({ agentId, roleKind, connector, size = 32, state = 'idle' }) {
  return (
    <MemberGlyph
      member={{ id: agentId, roleKind, connector, source: 'external' }}
      state={state}
      size={size}
    />
  )
}

export default AgentGlyph
