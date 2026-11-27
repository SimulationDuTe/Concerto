import React from 'react'
import { h, request } from '../api.js'
import { UnifiedDiffViewer } from './UnifiedDiffViewer.js'
import { downloadTextFile } from './renderers/exportUtils.js'

export function WorktreeActionBar({ sessionId, taskId, worktree, disabled = false }) {
  const [busy, setBusy] = React.useState('')
  const [diffResult, setDiffResult] = React.useState(null)
  const [statusMsg, setStatusMsg] = React.useState('')
  const [errMsg, setErrMsg] = React.useState('')

  async function runAction(kind) {
    setBusy(kind)
    setErrMsg('')
    setStatusMsg('')
    try {
      const res = await request(`/worktree/${kind}`, {
        method: 'POST',
        body: JSON.stringify({ sessionId, taskId }),
      })
      if (kind === 'diff') {
        setDiffResult(res)
      } else if (kind === 'merge') {
        setStatusMsg(res.noop ? res.detail : `已合并到主分支（${String(res.mergedCommit || '').slice(0, 7)}）`)
      } else if (kind === 'cleanup') {
        setDiffResult(null)
        setStatusMsg('临时 Worktree 已清理')
      }
    } catch (error) {
      setErrMsg(error.message || '操作失败')
    } finally {
      setBusy('')
    }
  }

  return h('div', { style: { fontSize: 'var(--cc-fs-caption)', marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 6, color: 'var(--cc-text-secondary)' }, 'data-concerto-worktree-actions': taskId },
    h('div', { style: { overflowWrap: 'anywhere' } },
      h('strong', null, 'Git Worktree 隔离：'),
      h('code', null, `${worktree.branch || ''} @ ${String(worktree.baseCommit || '').slice(0, 7)}${worktree.headCommit && worktree.headCommit !== worktree.baseCommit ? `..${String(worktree.headCommit).slice(0, 7)}` : ''}`),
      worktree.repositoryRoot && `（源仓库：${worktree.repositoryRoot}）`),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      h('button', { type: 'button', className: 'concerto-btn', disabled: disabled || Boolean(busy), onClick: () => runAction('diff') }, busy === 'diff' ? '读取中…' : '查看 Diff'),
      h('button', { type: 'button', className: 'concerto-btn concerto-btn--primary', disabled: disabled || Boolean(busy), onClick: () => runAction('merge') }, busy === 'merge' ? '合并中…' : '合并到主分支'),
      h('button', { type: 'button', className: 'concerto-btn concerto-btn--danger', disabled: disabled || Boolean(busy), onClick: () => runAction('cleanup') }, busy === 'cleanup' ? '清理中…' : '清理 Worktree')),
    statusMsg && h('div', { role: 'status', className: 'concerto-quiet' }, statusMsg),
    errMsg && h('div', { role: 'alert', className: 'concerto-field-error' }, errMsg),
    diffResult && h('details', { open: true, className: 'concerto-set-fold' },
      h('summary', null, `Diff 预览${diffResult.untrackedFiles?.length ? `（含 ${diffResult.untrackedFiles.length} 个未跟踪文件）` : ''}`),
      diffResult.stat && h('pre', { style: { margin: '4px 0', whiteSpace: 'pre-wrap', fontFamily: 'var(--cc-font-mono)', fontSize: 'var(--cc-fs-code)' } }, diffResult.stat),
      h(UnifiedDiffViewer, {
        diff: diffResult.diff || '',
        emptyText: diffResult.untrackedFiles?.length ? `未跟踪文件：${diffResult.untrackedFiles.join('、')}` : '无改动',
      })))
}

export function CloseoutReportBar({ sessionId, goalCompletion, onPreview }) {
  const [busy, setBusy] = React.useState('')
  const [notice, setNotice] = React.useState('')

  async function quickAction(kind) {
    setBusy(kind)
    setNotice('')
    try {
      const res = await request(`/runs/report?sessionId=${encodeURIComponent(sessionId)}`)
      if (kind === 'copy') {
        await navigator.clipboard?.writeText?.(res.markdown || '')
        setNotice('已复制 Markdown 结项交付单到剪贴板')
      } else {
        downloadTextFile(res.filename || 'concerto-report.md', res.markdown || '', 'text/markdown;charset=utf-8')
        setNotice(`已导出 ${res.filename || 'concerto-report.md'}`)
      }
    } catch (error) {
      setNotice(error?.message || '导出失败')
    } finally {
      setBusy('')
    }
  }

  return h('div', {
    'data-concerto-closeout-report-bar': 'true',
    style: {
      padding: '8px 12px',
      borderRadius: 'var(--cc-radius-ctrl)',
      border: '1px solid var(--cc-state-done)',
      background: 'var(--cc-card-nested-bg)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      flexWrap: 'wrap',
    },
  },
  h('div', { style: { fontSize: 'var(--cc-fs-meta)', display: 'flex', flexDirection: 'column', gap: 2 } },
    h('strong', null, '🎉 目标已结项 · 一键生成交付复盘单'),
    notice && h('span', { role: 'status', className: 'concerto-quiet' }, notice)),
  h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--primary',
      disabled: Boolean(busy),
      onClick: () => quickAction('copy'),
    }, busy === 'copy' ? '汇总中…' : '📋 复制复盘单'),
    h('button', {
      type: 'button',
      className: 'concerto-btn',
      disabled: Boolean(busy),
      onClick: () => quickAction('download'),
    }, busy === 'download' ? '导出中…' : '⬇ 导出 .md'),
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--ghost',
      disabled: Boolean(busy),
      onClick: () => onPreview?.(),
    }, '预览')))
}
