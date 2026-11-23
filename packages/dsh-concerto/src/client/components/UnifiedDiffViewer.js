import React from 'react'
import { h } from '../api.js'

/**
 * 将 unified `git diff` 文本解析为按文件分组的结构化块（纯函数，零外部依赖）。
 * @param {string} rawDiff
 */
export function parseUnifiedDiff(rawDiff) {
  const text = typeof rawDiff === 'string' ? rawDiff : ''
  if (!text.trim()) return []
  const lines = text.split(/\r?\n/)
  const files = []
  let current = null
  let oldLine = 0
  let newLine = 0

  const ensureFile = (name) => {
    current = { file: name || 'changes', added: 0, removed: 0, rows: [] }
    files.push(current)
  }

  for (const line of lines) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (gitHeader) {
      ensureFile(gitHeader[2])
      continue
    }
    if (!current) {
      if (line.startsWith('@@ ') || line.startsWith('+++ ') || line.startsWith('--- ')) {
        ensureFile('diff')
      } else {
        continue
      }
    }
    if (line.startsWith('index ') || line.startsWith('new file mode') || line.startsWith('deleted file mode') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hunk) {
      oldLine = Number.parseInt(hunk[1], 10) || 1
      newLine = Number.parseInt(hunk[2], 10) || 1
      current.rows.push({ kind: 'hunk', oldNo: '', newNo: '', text: line })
      continue
    }
    if (line.startsWith('+')) {
      current.added += 1
      current.rows.push({ kind: 'add', oldNo: '', newNo: String(newLine++), text: line })
    } else if (line.startsWith('-')) {
      current.removed += 1
      current.rows.push({ kind: 'del', oldNo: String(oldLine++), newNo: '', text: line })
    } else if (line.startsWith('\\')) {
      current.rows.push({ kind: 'meta', oldNo: '', newNo: '', text: line })
    } else {
      current.rows.push({ kind: 'ctx', oldNo: String(oldLine++), newNo: String(newLine++), text: line })
    }
  }
  return files
}

export function UnifiedDiffViewer({ diff = '', emptyText = '暂无文本改动。' }) {
  const files = React.useMemo(() => parseUnifiedDiff(diff), [diff])
  if (!diff || !diff.trim()) {
    return h('div', { className: 'concerto-quiet' }, emptyText)
  }
  if (files.length === 0) {
    return h('pre', { className: 'concerto-diff-fallback' }, diff)
  }
  return h('div', { className: 'concerto-diff-viewer', 'data-concerto-diff-viewer': 'true' },
    files.map((f, idx) => h('details', {
      key: `${f.file}-${idx}`,
      className: 'concerto-diff-file',
      open: files.length <= 4 || idx === 0,
    },
    h('summary', { className: 'concerto-diff-file-head' },
      h('span', { className: 'concerto-id' }, f.file),
      h('span', { className: 'concerto-diff-counts concerto-num' },
        f.added > 0 && h('span', { className: 'concerto-diff-add-count' }, `+${f.added}`),
        f.removed > 0 && h('span', { className: 'concerto-diff-del-count' }, `-${f.removed}`))),
    h('div', { className: 'concerto-diff-rows' },
      f.rows.map((row, rIdx) => h('div', {
        key: rIdx,
        className: `concerto-diff-row concerto-diff-row--${row.kind}`,
      },
      h('span', { className: 'concerto-diff-ln concerto-num', 'aria-hidden': true }, row.oldNo),
      h('span', { className: 'concerto-diff-ln concerto-num', 'aria-hidden': true }, row.newNo),
      h('span', { className: 'concerto-diff-code' }, row.text)))))))
}
