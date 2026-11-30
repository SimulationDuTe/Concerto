import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveGitBinary } from '../packages/concerto-core/runtime/workspace_scope.mjs'

const WIN = 'win32'

test('resolveGitBinary honors an explicit CONCERTO_GIT_BIN override', () => {
  const resolved = resolveGitBinary({
    env: { CONCERTO_GIT_BIN: 'D:\\tools\\git.exe' },
    pathValue: 'C:\\Windows',
    platform: WIN,
    fileExists: () => false,
  })
  assert.equal(resolved, 'D:\\tools\\git.exe')
})

test('resolveGitBinary finds git.exe on PATH before fixed install locations', () => {
  const seen = []
  const resolved = resolveGitBinary({
    env: { PATH: 'C:\\Windows;"F:\\Git\\cmd";C:\\Other', ProgramFiles: 'C:\\Program Files' },
    platform: WIN,
    fileExists: (path) => {
      seen.push(path)
      return path.toLowerCase() === 'f:\\git\\cmd\\git.exe'
    },
  })
  assert.equal(resolved, 'F:\\Git\\cmd\\git.exe')
  assert.ok(!seen.some((path) => path.toLowerCase().includes('program files')), 'PATH hit must win over fixed locations')
})

test('resolveGitBinary falls back to Program Files when PATH has no git', () => {
  const resolved = resolveGitBinary({
    env: { PATH: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
    platform: WIN,
    fileExists: (path) => path.toLowerCase() === 'c:\\program files\\git\\cmd\\git.exe',
  })
  assert.equal(resolved, 'C:\\Program Files\\Git\\cmd\\git.exe')
})

test('resolveGitBinary uses Git for Windows registry InstallPath when PATH is stripped', () => {
  const resolved = resolveGitBinary({
    env: { PATH: '', SystemRoot: 'C:\\Windows' },
    platform: WIN,
    fileExists: (path) => path.toLowerCase() === 'f:\\git\\cmd\\git.exe',
    readRegistry: () => 'F:\\Git',
  })
  assert.equal(resolved, 'F:\\Git\\cmd\\git.exe')
})

test('resolveGitBinary falls back to bare git when nothing is found', () => {
  const resolved = resolveGitBinary({
    env: { PATH: '' },
    platform: WIN,
    fileExists: () => false,
    readRegistry: () => '',
  })
  assert.equal(resolved, 'git')
})

test('resolveGitBinary does not invent a Windows install path on posix', () => {
  const resolved = resolveGitBinary({
    env: { PATH: '/usr/bin:/bin' },
    platform: 'linux',
    fileExists: (path) => /usr[\\/]bin[\\/]git$/.test(path),
  })
  assert.match(resolved, /usr[\\/]bin[\\/]git$/)
})
