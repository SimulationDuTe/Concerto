/**
 * DeepSeek Harness（`dsh --profile headless --json`）原生协议适配器。
 *
 * - 通过 `dsh --profile headless --json -` 以 NDJSON 协议流式交互；
 * - 捕获 `{"type":"session","sessionId":"..."}` 支持跨轮与跨重启 `--session-id` 严格续聊；
 * - 透传 `--permission-mode` 与 `--approval-policy`；
 * - 暴露子进程 `pid` 并在 cancel/dispose 时安全回收。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import { CONNECTOR_EVENT, CONNECTOR_CAPABILITY } from './contract.mjs'
import { findBinaryOnPath, spawnCrossPlatform } from './acp-adapter.mjs'

function safeKill(child) {
  try {
    if (child && Number.isInteger(child.pid) && child.exitCode === null && !child.killed) {
      child.kill()
    }
  } catch { /* ignore */ }
}

function defaultDshCandidates() {
  const home = os.homedir()
  const localApp = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  return [
    join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'),
    'F:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
    'C:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
  ]
}

export function buildDshHeadlessArgs({
  resumeSessionId = '',
  sandbox = 'workspace-write',
  approvals = 'ask',
} = {}) {
  const args = ['--profile', 'headless', '--json']
  if (typeof resumeSessionId === 'string' && resumeSessionId.trim()) {
    args.push('--session-id', resumeSessionId.trim())
  }
  if (sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access') {
    args.push('--permission-mode', sandbox)
  }
  const policy = approvals === 'accept' ? 'never' : 'ask'
  args.push('--approval-policy', policy)
  args.push('-')
  return args
}

export function createDshAdapter({
  bin = '',
  defaultCwd = '',
  timeoutMs = 180_000,
  spawnProcess = null,
} = {}) {
  const resolveBin = () => {
    if (bin && existsSync(bin)) return bin
    return findBinaryOnPath(['dsh', 'dsh.cmd'], defaultDshCandidates())
  }
  const doSpawn = (b, args, options) => (
    typeof spawnProcess === 'function' ? spawnProcess(b, args, options) : spawnCrossPlatform(b, args, options)
  )

  return {
    id: 'dsh',
    displayName: 'DeepSeek Harness (dsh)',
    protocol: 'dsh-headless',
    description: 'DeepSeek Harness 无头 JSON 协议（`dsh --profile headless --json`，支持会话恢复）',
    capabilities: {
      [CONNECTOR_CAPABILITY.streaming]: true,
      [CONNECTOR_CAPABILITY.approval]: false,
      [CONNECTOR_CAPABILITY.sameTurnQuestion]: false,
      [CONNECTOR_CAPABILITY.nextTurnQuestion]: true,
      [CONNECTOR_CAPABILITY.dynamicTools]: false,
      [CONNECTOR_CAPABILITY.cancel]: true,
      [CONNECTOR_CAPABILITY.resume]: true,
      [CONNECTOR_CAPABILITY.reconcile]: false,
    },

    async probe() {
      const resolved = resolveBin()
      if (!resolved) {
        return {
          ok: false,
          code: 'not_found',
          detail: '未检测到 DeepSeek Harness CLI（dsh / dsh.cmd），可安装后重试或改绑 OpenAI 兼容 API',
        }
      }
      return {
        ok: true,
        bin: resolved,
        version: 'dsh headless --json',
        capabilities: { ...this.capabilities },
      }
    },

    start({
      cwd = defaultCwd || process.cwd(),
      prompt = '',
      sandbox = 'workspace-write',
      approvals = 'ask',
      resumeSessionId = '',
      strictResume = false,
      onEvent = null,
      afterTurn = null,
    } = {}) {
      let child = null
      let cancelled = false
      let disposed = false
      const emit = (ev) => {
        if (disposed || typeof onEvent !== 'function') return
        try { onEvent({ ...ev, timestamp: new Date().toISOString() }) } catch { /* ignore */ }
      }

      const completion = (async () => {
        const resolved = resolveBin()
        if (!resolved) {
          const detail = '未找到 DeepSeek Harness CLI（dsh）'
          emit({ type: CONNECTOR_EVENT.failed, detail })
          return { ok: false, status: 'failed', code: 'not_found', detail, text: '' }
        }

        let currentPrompt = String(prompt ?? '')
        let activeSessionId = typeof resumeSessionId === 'string' && resumeSessionId.trim() ? resumeSessionId.trim() : ''
        let lastFinalText = ''

        while (!cancelled && !disposed) {
          const args = buildDshHeadlessArgs({
            resumeSessionId: activeSessionId,
            sandbox,
            approvals,
          })

          let turnText = ''
          let finalEvent = null
          let stderrBuf = ''
          let startedEmitted = false

          child = doSpawn(resolved, args, {
            cwd: cwd || process.cwd(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          })

          const rl = readline.createInterface({ input: child.stdout })
          child.stderr?.on('data', (chunk) => {
            stderrBuf = `${stderrBuf}${chunk.toString()}`.slice(-2000)
          })

          rl.on('line', (rawLine) => {
            const line = rawLine.trim()
            if (!line || !line.startsWith('{')) return
            let msg
            try { msg = JSON.parse(line) } catch { return }

            if (msg.type === 'session' && typeof msg.sessionId === 'string' && msg.sessionId) {
              const wasResume = Boolean(activeSessionId)
              activeSessionId = msg.sessionId
              if (!startedEmitted) {
                startedEmitted = true
                emit({
                  type: CONNECTOR_EVENT.started,
                  backend: 'dsh',
                  sessionId: activeSessionId,
                  pid: child?.pid ?? null,
                  phase: wasResume ? 'session.resumed' : 'turn.ack',
                })
                if (wasResume) {
                  emit({ type: 'session.resumed', sessionId: activeSessionId, backend: 'dsh' })
                }
              }
              return
            }

            if (msg.type === 'status') {
              emit({ type: CONNECTOR_EVENT.progress, phase: String(msg.phase || 'running'), text: String(msg.phase || '') })
              return
            }

            if (msg.type === 'delta' || msg.type === 'text_delta' || msg.type === 'assistant_delta') {
              const delta = typeof msg.delta === 'string' ? msg.delta : (typeof msg.text === 'string' ? msg.text : '')
              if (delta) {
                turnText += delta
                emit({ type: CONNECTOR_EVENT.outputDelta, delta })
              }
              return
            }

            if (msg.type === 'tool_result' || msg.type === 'tool_end') {
              emit({
                type: CONNECTOR_EVENT.commandCompleted,
                command: String(msg.name || msg.tool || 'tool'),
                exitCode: msg.isError ? 1 : 0,
                output: typeof msg.output === 'string' ? msg.output.slice(0, 1200) : '',
              })
              return
            }

            if (msg.type === 'final') {
              finalEvent = msg
              if (typeof msg.sessionId === 'string' && msg.sessionId) activeSessionId = msg.sessionId
              if (typeof msg.text === 'string' && msg.text && !turnText) {
                turnText = msg.text
                emit({ type: CONNECTOR_EVENT.outputDelta, delta: msg.text })
              }
            }
          })

          if (child.stdin?.writable) {
            child.stdin.write(currentPrompt)
            child.stdin.end()
          }

          const timer = setTimeout(() => safeKill(child), timeoutMs)
          const { code, signal, error } = await new Promise((resolveExit) => {
            child.once('error', (err) => resolveExit({ code: null, signal: null, error: err }))
            child.once('exit', (c, s) => resolveExit({ code: c, signal: s, error: null }))
          })
          clearTimeout(timer)
          try { rl.close() } catch { /* ignore */ }
          child = null

          if (cancelled || disposed) {
            return { ok: false, status: 'interrupted', detail: 'cancelled', text: turnText }
          }
          if (error) {
            const detail = String(error.message || error)
            emit({ type: CONNECTOR_EVENT.failed, detail })
            return { ok: false, status: 'failed', detail, text: turnText }
          }

          const finalText = typeof finalEvent?.text === 'string' && finalEvent.text.trim()
            ? finalEvent.text
            : turnText
          const finalErr = finalEvent?.reason?.kind === 'error'
            ? (finalEvent.reason.error?.message || finalEvent.reason.error?.code || 'DeepSeek Harness 返回错误')
            : ''

          if (finalErr || (code !== 0 && !finalText)) {
            const detail = finalErr || stderrBuf.trim() || `dsh exited with code=${code} signal=${signal}`
            if (strictResume && resumeSessionId && !startedEmitted) {
              emit({ type: 'session.resume_failed', previousSessionId: resumeSessionId, detail })
              return { ok: false, status: 'failed', code: 'resume_failed', detail, text: finalText }
            }
            emit({ type: CONNECTOR_EVENT.failed, detail })
            return { ok: false, status: 'failed', detail, text: finalText }
          }

          lastFinalText = finalText
          if (finalText) {
            emit({ type: CONNECTOR_EVENT.outputMessage, text: finalText })
          }

          if (typeof afterTurn === 'function' && activeSessionId) {
            const next = await afterTurn({ backend: 'dsh', sessionId: activeSessionId })
            if (next?.prompt && !cancelled && !disposed) {
              next.accepted?.()
              currentPrompt = String(next.prompt)
              continue
            }
          }

          emit({ type: CONNECTOR_EVENT.completed, text: lastFinalText })
          return { ok: true, status: 'completed', text: lastFinalText }
        }

        return { ok: false, status: 'interrupted', detail: 'cancelled', text: lastFinalText }
      })()

      return {
        completion,
        get pid() { return child?.pid ?? null },
        async cancel() {
          cancelled = true
          safeKill(child)
          return { ok: true }
        },
        dispose() {
          disposed = true
          safeKill(child)
        },
      }
    },
  }
}
