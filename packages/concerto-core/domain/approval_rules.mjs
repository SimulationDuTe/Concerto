/**
 * Pure domain logic for auto-approval rules (readonly + command whitelist).
 * Zero DSH imports, zero I/O.
 */

export const READONLY_CMD_RE = /^(git\s+(status|diff|log|show|branch|rev-parse)|ls\b|dir\b|cat\b|head\b|tail\b|rg\b|grep\b|find\b|pwd\b|echo\b|which\b|where\b|node\s+--test\b|npm\s+(test|run\s+test)\b|pytest\b|tsc\s+--noEmit\b|cargo\s+test\b|go\s+test\b)/i
export const SHELL_METACHAR_RE = /[\r\n\0<>|;&`]|(\$\()|(\$\{)/
export const DANGEROUS_SHELL_RE = /\b(rm|del|erase|rmdir|rd|mv|move|chmod|chown|icacls|sudo|su|curl|wget|iwr|invoke-webrequest|invoke-expression|iex|powershell|pwsh|cmd(?:\.exe)?|bash|sh|eval|exec|git\s+(push|reset|clean|checkout\s+--|branch\s+(?:-[dDmM]\b|--delete\b|--move\b))|npm\s+publish)\b|(?:\s-(?:exec|execdir|ok|delete)\b)|(?:--output(?:=|\s))/i

export function isUnsafeAutoApprovalCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  return SHELL_METACHAR_RE.test(cmd) || DANGEROUS_SHELL_RE.test(cmd)
}

export function resolveReviewApprovals(input, automatic) {
  if (input?.approvals && ['ask', 'accept', 'decline'].includes(input.approvals)) return input.approvals
  return automatic?.pending ? 'accept' : 'ask'
}

export function normalizeApprovalRules(raw) {
  const autoApproveReadonly = Boolean(raw?.autoApproveReadonly)
  const whitelist = Array.isArray(raw?.commandWhitelist)
    ? [...new Set(raw.commandWhitelist
      .map((s) => String(s || '').trim())
      .filter((s) => s.length > 0 && s.length <= 120 && !isUnsafeAutoApprovalCommand(s)))]
      .slice(0, 32)
    : []
  return { autoApproveReadonly, commandWhitelist: whitelist }
}

export function extractApprovalCommand(event) {
  const p = event?.payload ?? event ?? {}
  const raw = p.command ?? p.cmd ?? p.toolCall?.title ?? p.toolCall?.rawInput?.command ?? p.parsedCmd ?? ''
  if (Array.isArray(raw)) return raw.map(String).join(' ').trim()
  return String(raw || '').trim()
}

export function matchAutoApprovalRule(rawRules, event) {
  const rules = normalizeApprovalRules(rawRules)
  if (!rules.autoApproveReadonly && rules.commandWhitelist.length === 0) return { matched: false }
  const cmd = extractApprovalCommand(event)
  if (cmd && isUnsafeAutoApprovalCommand(cmd)) return { matched: false }
  const kind = String(event?.payload?.kind || event?.payload?.toolCall?.kind || event?.kind || '').toLowerCase()
  if (rules.autoApproveReadonly) {
    if (kind === 'read' || kind === 'search') return { matched: true, rule: 'auto_readonly' }
    if (cmd && READONLY_CMD_RE.test(cmd)) {
      return { matched: true, rule: 'auto_readonly' }
    }
  }
  if (cmd && rules.commandWhitelist.length > 0) {
    const lower = cmd.toLowerCase()
    for (const prefix of rules.commandWhitelist) {
      const pLower = prefix.toLowerCase()
      if (lower === pLower || lower.startsWith(`${pLower} `) || lower.startsWith(`${pLower}\t`)) {
        return { matched: true, rule: `whitelist:${prefix}` }
      }
    }
  }
  return { matched: false }
}
