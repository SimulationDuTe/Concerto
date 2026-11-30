import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCrossPlatform } from '../packages/concerto-core/connector/acp-adapter.mjs'

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawnCrossPlatform(command, args, { stdio: 'ignore' })
    child.on('error', (error) => resolve({ code: -1, error: error.message }))
    child.on('close', (code) => resolve({ code }))
  })
}

test('spawnCrossPlatform preserves a .cmd path with spaces and a spaced argument value', async () => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-cmd-'))
  const spaced = join(root, 'dir with spaces')
  mkdirSync(spaced)
  const capture = join(spaced, 'capture.cjs')
  writeFileSync(capture, [
    "const fs = require('node:fs')",
    "fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))",
    ''
  ].join('\n'))
  const cmd = join(spaced, 'probe.cmd')
  writeFileSync(cmd, '@echo off\r\nnode "%~dp0capture.cjs" %*\r\n')
  const output = join(root, 'argv.json')

  try {
    const result = await run(cmd, [output, 'path ok', 'value with spaces'])
    assert.equal(result.code, 0, result.error)
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), ['path ok', 'value with spaces'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
