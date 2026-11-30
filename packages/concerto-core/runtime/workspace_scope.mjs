import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const workspaceKey = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export function scopesOverlap(a, b) {
  if (!a || !b) return false
  const contains = (root, child) => {
    const part = relative(workspaceKey(root), workspaceKey(child))
    return part === '' || (part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part))
  }
  return contains(a, b) || contains(b, a)
}

/**
 * 解析 Git 可执行文件。
 *
 * 安装版由 Explorer / 快捷方式启动，进程 PATH 可能缺少用户自定义 Git 目录
 * （本机 Git 装在 `F:\Git\cmd`，不在 Program Files）。此前只查 Program Files
 * 三个固定目录后回退裸 `git`，一旦 PATH 不含 Git 就报 `git_unavailable`，
 * 写入型任务会静默退化成共享目录执行。这里按“显式配置 → PATH → 常见安装位
 * → Git for Windows 注册表 → 裸 git”的顺序解析，保证安装版仍能建立独立 Worktree。
 *
 * @param {object} [options]
 * @param {object} [options.env] 环境变量（测试注入）
 * @param {string} [options.pathValue] 额外 PATH（默认取 env.PATH / env.Path）
 * @param {(path:string)=>boolean} [options.fileExists] 文件存在判断（测试注入）
 * @param {string} [options.platform] 平台（测试注入）
 * @param {(args:string[])=>string} [options.readRegistry] 注册表读取（测试注入）
 */
export function resolveGitBinary(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fileExists = options.fileExists ?? ((path) => { try { return existsSync(path) } catch { return false } })
  const explicit = typeof env.CONCERTO_GIT_BIN === 'string' ? env.CONCERTO_GIT_BIN.trim() : ''
  if (explicit) return explicit

  // 1) 按 PATH 逐目录查找真实 git.exe（进程 PATH 有 Git 时最直接）。
  const pathValue = options.pathValue ?? env.PATH ?? env.Path ?? ''
  const exeNames = platform === 'win32' ? ['git.exe'] : ['git']
  for (const rawDir of String(pathValue).split(platform === 'win32' ? ';' : ':')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of exeNames) {
      const candidate = join(dir, name)
      if (fileExists(candidate)) return candidate
    }
  }

  // 2) 常见安装位置。
  const candidates = [
    join(env.ProgramFiles || '', 'Git', 'cmd', 'git.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Git', 'cmd', 'git.exe'),
    join(env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
  ]
  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate
  }

  // 3) Git for Windows 注册表 InstallPath（PATH 被裁剪时仍能定位自定义安装盘符）。
  if (platform === 'win32') {
    const readRegistry = options.readRegistry ?? defaultReadGitRegistry
    try {
      const installPath = String(readRegistry() || '').trim()
      if (installPath) {
        for (const sub of [['cmd', 'git.exe'], ['bin', 'git.exe']]) {
          const candidate = join(installPath, ...sub)
          if (fileExists(candidate)) return candidate
        }
      }
    } catch { /* 注册表不可用时继续回退 */ }
  }

  return 'git'
}

/** 读取 `HKLM\SOFTWARE\GitForWindows` 的 InstallPath；用绝对路径 reg.exe，避免 PATH 为空时无法执行。 */
function defaultReadGitRegistry() {
  if (process.platform !== 'win32') return ''
  const regExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
  try {
    const out = execFileSync(regExe, ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const match = String(out).match(/InstallPath\s+REG_SZ\s+(.+)/i)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

function gitBinary() {
  return resolveGitBinary()
}

function runGit(cwd, args) {
  return execFileSync(gitBinary(), ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function realDirPath(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  try {
    return realpathSync(value.trim())
  } catch {
    return resolve(value.trim())
  }
}

function sanitizeGitSlug(value, fallback = 'item') {
  const cleaned = String(value ?? '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || fallback
}

function parsePorcelainStatus(raw) {
  const records = String(raw ?? '').split('\0')
  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  const dirtyFiles = []
  let totalDirtyCount = 0
  for (let i = 0; i < records.length; i += 1) {
    const entry = records[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const file = entry.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1
    totalDirtyCount += 1
    if (x === '?' && y === '?') {
      untrackedCount += 1
      if (dirtyFiles.length < 50) dirtyFiles.push({ status: 'untracked', path: file })
      continue
    }
    if (x !== ' ' && x !== '?') stagedCount += 1
    if (y !== ' ') unstagedCount += 1
    if (dirtyFiles.length < 50) {
      dirtyFiles.push({ status: `${x}${y}`.trim() || 'modified', path: file })
    }
  }
  return {
    dirty: totalDirtyCount > 0,
    stagedCount,
    unstagedCount,
    untrackedCount,
    totalDirtyCount,
    dirtyFiles,
  }
}

export function inspectGitWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return { isGit: false, available: false, reason: 'missing_directory', detail: 'working directory is empty' }
  }
  const target = realDirPath(cwd)
  try {
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      return { isGit: false, available: false, reason: 'missing_directory', detail: `directory not found: ${target}` }
    }
  } catch (error) {
    return { isGit: false, available: false, reason: 'missing_directory', detail: String(error?.message || error) }
  }

  let repositoryRoot
  try {
    repositoryRoot = realDirPath(runGit(target, ['rev-parse', '--show-toplevel']).trim())
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { isGit: false, available: false, reason: 'git_unavailable', detail: 'git executable unavailable' }
    }
    return { isGit: false, available: false, reason: 'not_git_repository', detail: String(error?.stderr || error?.message || 'not a git repository').trim() }
  }

  let baseCommit
  try {
    baseCommit = runGit(repositoryRoot, ['rev-parse', '--verify', 'HEAD']).trim()
  } catch (error) {
    return {
      isGit: true,
      available: false,
      reason: 'unborn_head',
      repositoryRoot,
      dirty: false,
      detail: String(error?.stderr || error?.message || 'git repository has no HEAD commit yet').trim(),
    }
  }

  let baseBranch = 'HEAD'
  try {
    baseBranch = runGit(repositoryRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() || 'HEAD'
  } catch { /* detached or minimal repo */ }

  let statusInfo = { dirty: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, totalDirtyCount: 0, dirtyFiles: [] }
  try {
    const rawStatus = runGit(repositoryRoot, ['status', '--porcelain=v1', '-uall', '-z'])
    statusInfo = parsePorcelainStatus(rawStatus)
  } catch (error) {
    return {
      isGit: true,
      available: false,
      reason: 'status_failed',
      repositoryRoot,
      baseCommit,
      baseBranch,
      detail: String(error?.stderr || error?.message || 'failed to inspect git status').trim(),
    }
  }

  return {
    isGit: true,
    available: true,
    repositoryRoot,
    baseCommit,
    baseBranch,
    ...statusInfo,
  }
}

export function createGitWorktree({
  repositoryRoot,
  baseCommit,
  baseRef = null,
  stackedFromTaskId = null,
  stackedFromBranch = null,
  taskId,
  executionId,
}) {
  const repoRoot = realDirPath(repositoryRoot)
  if (!repoRoot || !baseCommit) {
    return { ok: false, reason: 'worktree_create_failed', detail: 'repositoryRoot and baseCommit are required' }
  }
  let effectiveBase = baseCommit
  let stacked = false
  if (typeof baseRef === 'string' && baseRef.trim()) {
    try {
      const resolvedRef = runGit(repoRoot, ['rev-parse', '--verify', `${baseRef.trim()}^{commit}`]).trim()
      if (resolvedRef) {
        effectiveBase = resolvedRef
        stacked = true
      }
    } catch { /* fall back to repository baseCommit if upstream commit is unavailable */ }
  }
  const branch = `concerto/${sanitizeGitSlug(taskId, 'task').slice(0, 40)}/${sanitizeGitSlug(executionId, 'exec').slice(-16)}`
  let parentDir = ''
  try {
    const tmpRoot = realpathSync(os.tmpdir())
    parentDir = realpathSync(mkdtempSync(join(tmpRoot, 'concerto-wt-')))
    const targetPath = join(parentDir, 'repo')
    runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, effectiveBase])
    const realWorktreePath = realpathSync(targetPath)
    if (scopesOverlap(repoRoot, realWorktreePath)) {
      removeGitWorktree({ repositoryRoot: repoRoot, path: realWorktreePath, branch })
      return { ok: false, reason: 'worktree_create_failed', detail: 'created worktree overlaps repository root' }
    }
    return {
      ok: true,
      worktree: {
        executionId: String(executionId || ''),
        repositoryRoot: repoRoot,
        path: realWorktreePath,
        branch,
        baseCommit: effectiveBase,
        headCommit: effectiveBase,
        ...(stacked && stackedFromTaskId ? { stackedFromTaskId: String(stackedFromTaskId) } : {}),
        ...(stacked && stackedFromBranch ? { stackedFromBranch: String(stackedFromBranch) } : {}),
      },
    }
  } catch (error) {
    if (parentDir) {
      try { rmSync(parentDir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    }
    return {
      ok: false,
      reason: 'worktree_create_failed',
      detail: String(error?.stderr || error?.message || 'git worktree add failed').trim(),
    }
  }
}

export async function createGitWorktreeWithHost({
  repositoryRoot,
  baseCommit,
  baseRef = null,
  stackedFromTaskId = null,
  stackedFromBranch = null,
  taskId,
  executionId,
  hostWorktrees = null,
}) {
  if (hostWorktrees?.concertoVerified === true && typeof hostWorktrees.create === 'function') {
    const repoRoot = realDirPath(repositoryRoot)
    let effectiveBase = baseCommit
    let stacked = false
    if (typeof baseRef === 'string' && baseRef.trim()) {
      try {
        const resolvedRef = runGit(repoRoot, ['rev-parse', '--verify', `${baseRef.trim()}^{commit}`]).trim()
        if (resolvedRef) {
          effectiveBase = resolvedRef
          stacked = true
        }
      } catch { /* fall back to baseCommit */ }
    }
    const branch = `concerto/${sanitizeGitSlug(taskId, 'task').slice(0, 40)}/${sanitizeGitSlug(executionId, 'exec').slice(-16)}`
    try {
      const created = await hostWorktrees.create({ repositoryRoot: repoRoot, baseCommit: effectiveBase, branch, taskId, executionId })
      const createdPath = realDirPath(created?.path)
      if (!createdPath || !existsSync(createdPath) || scopesOverlap(repoRoot, createdPath)) {
        return { ok: false, reason: 'worktree_create_failed', detail: 'host worktree API returned an invalid or overlapping path' }
      }
      let headCommit = effectiveBase
      try { headCommit = runGit(createdPath, ['rev-parse', '--verify', 'HEAD']).trim() || effectiveBase } catch { /* keep baseCommit */ }
      return {
        ok: true,
        worktree: {
          executionId: String(executionId || ''),
          repositoryRoot: repoRoot,
          path: createdPath,
          branch: String(created?.branch || branch),
          baseCommit: String(created?.baseCommit || effectiveBase),
          headCommit,
          hostManaged: true,
          ...(stacked && stackedFromTaskId ? { stackedFromTaskId: String(stackedFromTaskId) } : {}),
          ...(stacked && stackedFromBranch ? { stackedFromBranch: String(stackedFromBranch) } : {}),
        },
      }
    } catch (error) {
      return { ok: false, reason: 'worktree_create_failed', detail: String(error?.message || error) }
    }
  }
  return createGitWorktree({ repositoryRoot, baseCommit, baseRef, stackedFromTaskId, stackedFromBranch, taskId, executionId })
}

export function inspectGitWorktreeDelivery(worktree) {
  if (!worktree || typeof worktree.path !== 'string' || !worktree.path) return worktree ?? null
  const wtPath = realDirPath(worktree.path)
  if (!existsSync(wtPath)) return { ...worktree }
  let headCommit = worktree.headCommit || worktree.baseCommit || ''
  try {
    headCommit = runGit(wtPath, ['rev-parse', '--verify', 'HEAD']).trim() || headCommit
  } catch { /* keep previous */ }
  let committedFiles = []
  if (worktree.baseCommit && headCommit && worktree.baseCommit !== headCommit) {
    try {
      committedFiles = runGit(wtPath, ['diff', '--name-only', `${worktree.baseCommit}..${headCommit}`])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 100)
    } catch { /* keep empty */ }
  }
  let uncommittedFiles = []
  try {
    const status = parsePorcelainStatus(runGit(wtPath, ['status', '--porcelain=v1', '-uall', '-z']))
    uncommittedFiles = status.dirtyFiles.map((entry) => entry.path)
  } catch { /* keep empty */ }
  return {
    ...worktree,
    headCommit,
    diffRange: worktree.baseCommit && headCommit ? `${worktree.baseCommit}..${headCommit}` : null,
    committedFiles,
    uncommittedFiles,
  }
}

export function removeGitWorktree(worktree) {
  if (!worktree?.path) return false
  const wtPath = realDirPath(worktree.path)
  const repoRoot = worktree.repositoryRoot ? realDirPath(worktree.repositoryRoot) : ''
  try {
    if (repoRoot && existsSync(repoRoot)) {
      try { runGit(repoRoot, ['worktree', 'remove', '--force', wtPath]) } catch { /* continue cleanup */ }
      if (worktree.branch) {
        try { runGit(repoRoot, ['branch', '-D', worktree.branch]) } catch { /* best effort */ }
      }
      try { runGit(repoRoot, ['worktree', 'prune']) } catch { /* best effort */ }
    }
    const parent = resolve(wtPath, '..')
    if (parent.includes('concerto-wt-') && scopesOverlap(os.tmpdir(), parent)) {
      rmSync(parent, { recursive: true, force: true })
    } else if (scopesOverlap(os.tmpdir(), wtPath)) {
      rmSync(wtPath, { recursive: true, force: true })
    }
    return true
  } catch {
    return false
  }
}

export function inspectGitWorktreeDiff(worktree, { maxChars = 24000 } = {}) {
  if (!worktree?.path) return { ok: false, code: 'not_found', detail: '任务未绑定 Git Worktree' }
  const wtPath = realDirPath(worktree.path)
  if (!existsSync(wtPath)) return { ok: false, code: 'not_found', detail: 'Worktree 目录已不存在或已被清理' }
  try {
    const headCommit = runGit(wtPath, ['rev-parse', '--verify', 'HEAD']).trim()
    const base = worktree.baseCommit || headCommit
    const stat = base ? runGit(wtPath, ['diff', '--stat', base]).trim() : ''
    let rawDiff = base ? runGit(wtPath, ['diff', base]) : ''
    const status = parsePorcelainStatus(runGit(wtPath, ['status', '--porcelain=v1', '-uall', '-z']))
    const untrackedFiles = status.dirtyFiles.filter((f) => f.status === 'untracked').map((f) => f.path)
    const truncated = rawDiff.length > maxChars
    if (truncated) rawDiff = `${rawDiff.slice(0, maxChars)}\n...（Diff 超过 ${maxChars} 字符已截断）`
    return { ok: true, baseCommit: base, headCommit, stat, diff: rawDiff, untrackedFiles, truncated }
  } catch (error) {
    return { ok: false, code: 'invalid', detail: `读取 Worktree Diff 失败：${error?.message || error}` }
  }
}

export function mergeGitWorktree(worktree) {
  if (!worktree?.path || !worktree?.repositoryRoot) {
    return { ok: false, code: 'not_found', detail: '任务未绑定可合并的 Git Worktree' }
  }
  const wtPath = realDirPath(worktree.path)
  const repoRoot = realDirPath(worktree.repositoryRoot)
  if (!existsSync(wtPath) || !existsSync(repoRoot)) {
    return { ok: false, code: 'not_found', detail: 'Worktree 或主仓库目录不存在' }
  }
  try {
    const mainStatus = parsePorcelainStatus(runGit(repoRoot, ['status', '--porcelain=v1', '-uall', '-z']))
    if (mainStatus.dirty) {
      return { ok: false, code: 'precondition_failed', detail: `主工作区存在 ${mainStatus.dirtyFiles.length} 项未提交改动，请先提交或暂存后再合并` }
    }
    const wtStatus = parsePorcelainStatus(runGit(wtPath, ['status', '--porcelain=v1', '-uall', '-z']))
    if (wtStatus.dirty) {
      runGit(wtPath, ['add', '-A'])
      runGit(wtPath, ['-c', 'user.name=Concerto', '-c', 'user.email=concerto@local', 'commit', '-m', `Concerto worktree delivery (${worktree.branch || 'task'})`])
    }
    const headCommit = runGit(wtPath, ['rev-parse', '--verify', 'HEAD']).trim()
    if (worktree.baseCommit && headCommit === worktree.baseCommit) {
      return { ok: true, noop: true, mergedCommit: headCommit, detail: 'Worktree 相比基线无新改动，无需合并' }
    }
    const targetRef = worktree.branch || headCommit
    try {
      runGit(repoRoot, ['merge', '--no-ff', '-m', `Merge Concerto worktree ${targetRef}`, targetRef])
    } catch (mergeErr) {
      try { runGit(repoRoot, ['merge', '--abort']) } catch { /* ignore */ }
      return { ok: false, code: 'conflict', detail: `合并存在冲突并已自动中止：${mergeErr?.message || mergeErr}` }
    }
    const mergedCommit = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']).trim()
    return { ok: true, mergedCommit, branch: worktree.branch || null }
  } catch (error) {
    return { ok: false, code: 'invalid', detail: `合并 Worktree 失败：${error?.message || error}` }
  }
}

export function ensureDirIfMissing(dir) {
  mkdirSync(dir, { recursive: true })
}

/**
 * 在指定工作目录（优先任务独立 Worktree）执行团队配置的自动验证门禁命令（Verification Gate）。
 * 捕获截断后的 stdout/stderr，超时自动终止，绝不抛出未捕获异常。
 */
export function runVerificationCommand({ command, cwd, timeoutMs = 60000, maxOutputBytes = 8192 } = {}) {
  const cmd = typeof command === 'string' ? command.trim() : ''
  const targetDir = typeof cwd === 'string' && cwd.trim() ? realDirPath(cwd.trim()) : ''
  const limitMs = Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? Math.min(timeoutMs, 600000) : 60000
  const startedAt = Date.now()
  if (!cmd) {
    return Promise.resolve({ ok: true, skipped: true, reason: 'no_command', command: '', cwd: targetDir, exitCode: 0, timedOut: false, durationMs: 0, stdout: '', stderr: '', output: '', ranAt: new Date().toISOString() })
  }
  if (!targetDir || !existsSync(targetDir)) {
    return Promise.resolve({
      ok: false,
      skipped: false,
      command: cmd,
      cwd: targetDir,
      exitCode: -1,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: '验证目录不存在或不可访问',
      output: '验证目录不存在或不可访问',
      ranAt: new Date().toISOString(),
    })
  }

  function killProcessTree(child) {
    if (!child || !Number.isInteger(child.pid) || child.exitCode !== null) return
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 3000,
        })
      } catch { /* ignore if process already exited */ }
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch { /* fall through */ }
    }
    try { child.kill() } catch { /* ignore */ }
  }

  return new Promise((resolveDone) => {
    let child
    try {
      child = spawn(cmd, [], {
        cwd: targetDir,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      const msg = String(error?.message || error)
      resolveDone({
        ok: false, skipped: false, command: cmd, cwd: targetDir, exitCode: -1, timedOut: false,
        durationMs: Date.now() - startedAt, stdout: '', stderr: msg, output: msg, ranAt: new Date().toISOString(),
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const appendTail = (prev, chunk) => {
      const next = prev + chunk
      return next.length > maxOutputBytes ? next.slice(next.length - maxOutputBytes) : next
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk) })
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk) })

    const finish = (exitCode, extraError = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const combinedErr = extraError ? (stderr ? `${stderr}\n${extraError}` : extraError) : stderr
      const combined = [stdout.trim(), combinedErr.trim()].filter(Boolean).join('\n')
      resolveDone({
        ok: !timedOut && exitCode === 0,
        skipped: false,
        command: cmd,
        cwd: targetDir,
        exitCode: Number.isInteger(exitCode) ? exitCode : -1,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: combinedErr.trim(),
        output: combined.slice(-maxOutputBytes),
        ranAt: new Date().toISOString(),
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
      finish(-1, `验证命令执行超时（>${Math.round(limitMs / 1000)}s）`)
    }, limitMs)

    child.once('error', (err) => finish(-1, String(err?.message || err)))
    child.once('close', (code) => finish(code))
  })
}

/**
 * 批量预检多个任务的 Git Worktree 状态与交叉文件冲突风险。
 * @param {Array<{ taskId: string, title?: string, state?: string, worktree: object }>} entries
 */
export function inspectBatchWorktrees(entries = []) {
  const fileOwners = new Map()
  const items = []
  for (const entry of entries) {
    if (!entry?.worktree?.path) continue
    const wtPath = realDirPath(entry.worktree.path)
    const exists = existsSync(wtPath)
    const inspected = exists ? inspectGitWorktreeDelivery(entry.worktree) : entry.worktree
    const files = [...new Set([
      ...(Array.isArray(inspected?.committedFiles) ? inspected.committedFiles : []),
      ...(Array.isArray(inspected?.uncommittedFiles) ? inspected.uncommittedFiles : []),
    ])].sort((a, b) => a.localeCompare(b))
    for (const f of files) {
      const list = fileOwners.get(f) ?? []
      list.push(entry.taskId)
      fileOwners.set(f, list)
    }
    items.push({
      taskId: entry.taskId,
      title: entry.title || entry.taskId,
      state: entry.state || 'unknown',
      branch: inspected?.branch || entry.worktree.branch || null,
      ...(entry.worktree.stackedFromTaskId ? { stackedFromTaskId: entry.worktree.stackedFromTaskId } : {}),
      path: wtPath,
      exists,
      files,
      fileCount: files.length,
      conflictRisk: exists ? 'clean' : 'missing',
      overlapFiles: [],
    })
  }
  const overlaps = []
  for (const [file, taskIds] of fileOwners.entries()) {
    if (taskIds.length > 1) {
      overlaps.push({ file, taskIds })
      for (const item of items) {
        if (taskIds.includes(item.taskId)) {
          item.conflictRisk = 'overlap'
          item.overlapFiles.push(file)
        }
      }
    }
  }
  return {
    ok: true,
    items,
    overlaps,
    mergeableCount: items.filter((i) => i.exists).length,
  }
}

/**
 * 按拓扑顺序（先父分支再叠分支）批量合并多个任务的 Git Worktree 回主分支；遇到冲突立即安全中止后续合并。
 */
export function batchMergeWorktrees(entries = [], { cleanupAfterMerge = true } = {}) {
  const byId = new Map(entries.filter((e) => e?.taskId).map((e) => [e.taskId, e]))
  const ordered = []
  const visited = new Set()
  const visiting = new Set()
  const visit = (entry) => {
    if (!entry || visited.has(entry)) return
    if (visiting.has(entry)) return
    visiting.add(entry)
    const parentId = entry.worktree?.stackedFromTaskId
    if (parentId && byId.has(parentId)) {
      visit(byId.get(parentId))
    }
    visiting.delete(entry)
    visited.add(entry)
    ordered.push(entry)
  }
  for (const entry of entries) visit(entry)

  const results = []
  let mergedCount = 0
  let failedTaskId = null
  for (const entry of ordered) {
    if (!entry?.worktree?.path) continue
    const res = mergeGitWorktree(entry.worktree)
    if (!res.ok) {
      failedTaskId = entry.taskId
      results.push({ taskId: entry.taskId, ok: false, code: res.code, detail: res.detail })
      break
    }
    let cleaned = false
    if (cleanupAfterMerge) {
      cleaned = removeGitWorktree(entry.worktree)
    }
    mergedCount += 1
    results.push({
      taskId: entry.taskId,
      ok: true,
      noop: Boolean(res.noop),
      mergedCommit: res.mergedCommit || null,
      cleaned,
      detail: res.detail || '',
    })
  }
  return {
    ok: failedTaskId === null,
    mergedCount,
    failedTaskId,
    results,
  }
}
