export function draftMentionAtCaret(text, caret, mentions) {
  if (!Number.isInteger(caret) || mentions.some((mention) => mention.start < caret && caret <= mention.end)) return null
  const match = /(?:^|[\s，。！、；：!?:(（])@([^@\n，。！、；：!?()（）]*)$/u.exec(text.slice(0, caret))
  if (!match || match[1].length > 60 || /\s{2,}/u.test(match[1])) return null
  return { start: caret - match[1].length - 1, end: caret, query: match[1].trim().toLowerCase() }
}

// Preserve untouched spans as the user types before or after a selected role.
export function remapDraftMentions(before, after, mentions) {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let end = before.length
  let newEnd = after.length
  while (end > start && newEnd > start && before[end - 1] === after[newEnd - 1]) {
    end -= 1
    newEnd -= 1
  }
  const delta = newEnd - end
  return mentions.flatMap((mention) => {
    if (mention.end <= start) return [mention]
    if (mention.start >= end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }]
    return []
  })
}
