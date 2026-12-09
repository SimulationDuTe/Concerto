/**
 * 通用 OpenAI 兼容 API 协议适配器（MemberConnector 实现）。
 *
 * 用于在 Concerto 统一协议会话中直接承载任意 OpenAI 兼容大模型接口
 * （DeepSeek / 豆包火山方舟 / Gemini / OpenAI / OpenRouter / Ollama / vLLM 等）：
 * - 原生 SSE 流式输出（stream: true → output.delta）；
 * - 支持多轮上下文保持（afterTurn 热连接续聊）与 AbortController 随时停止；
 * - 零外部依赖，复用了 commander-runner.mjs 的端点与密钥解析逻辑。
 */
import { CONNECTOR_EVENT, CONNECTOR_CAPABILITY } from './contract.mjs'
import {
  checkApiEndpoint,
  resolveApiKeyValue,
  resolveChatCompletionsUrl,
} from './commander-runner.mjs'

function extractSseLines(buffer) {
  const lines = buffer.split(/\r?\n/)
  const rest = lines.pop() ?? ''
  return { lines, rest }
}

/**
 * 创建 OpenAI 兼容 API 连接器适配器。
 *
 * @param {object} options
 * @param {string} options.id 连接器 ID
 * @param {string} [options.displayName] 展示名
 * @param {string} options.baseUrl OpenAI 兼容 Base URL（如 https://api.deepseek.com/v1）
 * @param {string} options.model 模型名称
 * @param {string} [options.apiKey] API Key 或 `env:VAR` 引用
 * @param {string} [options.systemPrompt] 可选默认系统提示词
 * @param {number} [options.timeoutMs] 单轮超时
 * @param {Function} [options.fetchImpl] 可注入 fetch（便于单测）
 */
export function createApiAdapter({
  id = 'custom-api',
  displayName = 'OpenAI 兼容 API',
  baseUrl = '',
  model = '',
  apiKey = '',
  systemPrompt = '',
  timeoutMs = 120_000,
  description = '',
  fetchImpl = null,
} = {}) {
  const cleanUrl = String(baseUrl || '').trim()
  const cleanModel = String(model || '').trim()
  const endpoint = resolveChatCompletionsUrl(cleanUrl)
  const doFetch = (...args) => (typeof fetchImpl === 'function' ? fetchImpl(...args) : globalThis.fetch(...args))

  return {
    id,
    displayName,
    protocol: 'openai-api',
    description: description || `OpenAI 兼容 API（${cleanModel || '未指定模型'} @ ${cleanUrl || '未配置'}）`,
    capabilities: {
      [CONNECTOR_CAPABILITY.streaming]: true,
      [CONNECTOR_CAPABILITY.approval]: false,
      [CONNECTOR_CAPABILITY.sameTurnQuestion]: false,
      [CONNECTOR_CAPABILITY.nextTurnQuestion]: true,
      [CONNECTOR_CAPABILITY.dynamicTools]: false,
      [CONNECTOR_CAPABILITY.cancel]: true,
      [CONNECTOR_CAPABILITY.resume]: false,
      [CONNECTOR_CAPABILITY.reconcile]: false,
    },

    async probe() {
      if (!endpoint || !cleanModel) {
        return {
          ok: false,
          code: 'invalid',
          detail: '请填写完整的 API Base URL 和模型名称',
        }
      }
      const checked = await checkApiEndpoint({
        baseUrl: cleanUrl,
        apiKey,
        model: cleanModel,
      })
      if (checked.state === 'reachable') {
        return {
          ok: true,
          bin: cleanUrl,
          version: checked.version || `${cleanModel} 已连通`,
          capabilities: { ...this.capabilities },
        }
      }
      return {
        ok: false,
        code: checked.reason || 'unreachable',
        detail: checked.detail || 'API 端点不可达',
      }
    },

    start({
      prompt = '',
      systemPrompt: turnSystemPrompt = '',
      model: turnModel = '',
      onEvent = null,
      afterTurn = null,
    } = {}) {
      const selectedModel = turnModel.trim() || cleanModel
      let cancelled = false
      let disposed = false
      let activeController = null
      const sessionId = `api-${id}-${Date.now().toString(36)}`
      const emit = (ev) => {
        if (disposed || typeof onEvent !== 'function') return
        try { onEvent({ ...ev, timestamp: new Date().toISOString() }) } catch { /* ignore listener errors */ }
      }

      const completion = (async () => {
        if (!endpoint || !selectedModel) {
          const detail = 'API 连接器缺少 baseUrl 或 model'
          emit({ type: CONNECTOR_EVENT.failed, detail })
          return { ok: false, status: 'failed', detail, text: '' }
        }

        const resolvedKey = resolveApiKeyValue(apiKey)
        const history = []
        const effectiveSys = String(turnSystemPrompt || systemPrompt || '').trim()
        if (effectiveSys) history.push({ role: 'system', content: effectiveSys })

        emit({
          type: CONNECTOR_EVENT.started,
          backend: id,
          sessionId,
          phase: 'turn.sent',
        })

        let currentPrompt = String(prompt ?? '')
        let lastReply = ''

        while (!cancelled && !disposed) {
          history.push({ role: 'user', content: currentPrompt })
          emit({ type: CONNECTOR_EVENT.progress, phase: 'turn.ack', text: `正在请求 ${cleanModel}…` })

          activeController = new AbortController()
          const timer = setTimeout(() => activeController?.abort(), timeoutMs)
          let replyText = ''

          try {
            const res = await doFetch(endpoint, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(resolvedKey ? { authorization: `Bearer ${resolvedKey}` } : {}),
              },
              body: JSON.stringify({
                model: selectedModel,
                messages: history.slice(-32),
                stream: true,
              }),
              signal: activeController.signal,
            })

            if (!res.ok) {
              const errBody = (await res.text()).slice(0, 400)
              const detail = `API 返回 HTTP ${res.status}${errBody ? `：${errBody}` : ''}`
              emit({ type: CONNECTOR_EVENT.failed, detail })
              return { ok: false, status: 'failed', detail, text: replyText }
            }

            const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase()
            if (contentType.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function') {
              const reader = res.body.getReader()
              const decoder = new TextDecoder()
              let buf = ''
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const { lines, rest } = extractSseLines(buf)
                buf = rest
                for (const rawLine of lines) {
                  const line = rawLine.trim()
                  if (!line || !line.startsWith('data:')) continue
                  const payload = line.slice(5).trim()
                  if (payload === '[DONE]') continue
                  try {
                    const chunk = JSON.parse(payload)
                    const delta = chunk?.choices?.[0]?.delta?.content
                    if (typeof delta === 'string' && delta) {
                      replyText += delta
                      emit({ type: CONNECTOR_EVENT.outputDelta, delta })
                    }
                  } catch { /* ignore non-json SSE keepalive */ }
                }
              }
            } else {
              const rawText = await res.text()
              try {
                const json = JSON.parse(rawText)
                const content = json?.choices?.[0]?.message?.content
                if (typeof content === 'string' && content) {
                  replyText = content
                  emit({ type: CONNECTOR_EVENT.outputDelta, delta: content })
                }
              } catch {
                if (rawText.trim()) {
                  replyText = rawText.trim()
                  emit({ type: CONNECTOR_EVENT.outputDelta, delta: replyText })
                }
              }
            }
          } catch (error) {
            if (cancelled || disposed) {
              return { ok: false, status: 'interrupted', detail: 'cancelled', text: replyText }
            }
            const detail = error?.name === 'AbortError'
              ? `API 请求超时（>${Math.round(timeoutMs / 1000)}s）`
              : String(error?.message || error)
            emit({ type: CONNECTOR_EVENT.failed, detail })
            return { ok: false, status: 'failed', detail, text: replyText }
          } finally {
            clearTimeout(timer)
            activeController = null
          }

          if (cancelled || disposed) {
            return { ok: false, status: 'interrupted', detail: 'cancelled', text: replyText }
          }

          history.push({ role: 'assistant', content: replyText })
          lastReply = replyText
          if (replyText) {
            emit({ type: CONNECTOR_EVENT.outputMessage, text: replyText })
          }

          if (typeof afterTurn === 'function') {
            const next = await afterTurn({ backend: id, sessionId })
            if (next?.prompt && !cancelled && !disposed) {
              next.accepted?.()
              currentPrompt = String(next.prompt)
              continue
            }
          }

          emit({ type: CONNECTOR_EVENT.completed, text: lastReply })
          return { ok: true, status: 'completed', text: lastReply }
        }

        return { ok: false, status: 'interrupted', detail: 'cancelled', text: lastReply }
      })()

      return {
        completion,
        get pid() { return null },
        async cancel() {
          cancelled = true
          try { activeController?.abort() } catch { /* ignore */ }
          return { ok: true }
        },
        dispose() {
          disposed = true
          try { activeController?.abort() } catch { /* ignore */ }
        },
      }
    },
  }
}
