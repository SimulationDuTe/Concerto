import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const ACTION = 'concerto_project_delivery'
const inputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    worker: { type: 'string', description: 'Name or ID of the other Agent explicitly chosen by the user.' },
    reviewer: { type: 'string', description: 'Independent reviewer, when named by the user.' },
    title: { type: 'string' },
    objective: { type: 'string', description: 'Only the authorized code changes and the requested verification.' },
    acceptance: { type: 'array', minItems: 1, items: { type: 'string' } },
  },
  required: ['worker', 'title', 'objective', 'acceptance'],
}

const show = (value) => ({ content: JSON.stringify(value) })
const nextStage = (task) => [task.stage, task.result?.id, task.review?.id].join(':')

export default {
  id: 'concerto-project-delivery',
  async setup(ctx) {
    const { credentialFile, hubFile } = ctx.options
    const directory = ctx.location.directory
    const originatingMessages = new Set()
    const reported = new Set()
    const controller = new AbortController()

    async function request(action, payload, signal = controller.signal) {
      const [credential, hub] = await Promise.all([
        readFile(credentialFile, 'utf8').then(JSON.parse),
        readFile(hubFile, 'utf8').then(JSON.parse),
      ])
      const url = new URL(hub.url)
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
        throw new Error('Concerto project delivery requires a local Hub.')
      }
      const send = () => fetch(url, {
        method: 'POST',
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        headers: {
          authorization: `Bearer ${credential.token}`, 'content-type': 'application/json', connection: 'close',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: `concerto/project-delivery/${action}`,
          params: { directory, ...payload },
        }),
      })
      let response
      try {
        response = await send()
      } catch (error) {
        // Read-only delivery calls can retry a broken socket without dispatching work again.
        if (action === 'start' || signal.aborted) throw error
        response = await send()
      }
      if (response.status === 401) throw new Error('Concerto 原厂连接已断开。')
      if (!response.ok) throw new Error(`Concerto Hub HTTP ${response.status}`)
      const envelope = await response.json()
      if (envelope.error) throw new Error(envelope.error.message)
      return envelope.result
    }

    await ctx.permission.hook('evaluate', (event) => {
      if (event.action === ACTION && event.effect !== 'deny') event.effect = 'ask'
    })

    const describe = (task) => `Concerto · ${task.label} · ${task.taskId}`
    async function publish(origin, task) {
      const stamp = createHash('sha256').update(JSON.stringify([origin, nextStage(task)])).digest('hex')
      const id = `msg_${stamp.slice(0, 26)}`
      if (reported.has(id)) return
      reported.add(id)
      try {
        const description = describe(task)
        await ctx.session.synthetic({
          sessionID: origin.sessionId,
          id,
          description,
          text: task.finished ? `${description}\n${JSON.stringify(task)}` : description,
          resume: false,
          metadata: { source: 'concerto', taskId: task.taskId, originMessageId: origin.messageId },
        })
      } catch (error) {
        reported.delete(id)
        throw error
      }
    }

    async function follow(origin, task, context) {
      const until = Date.now() + 25 * 60_000
      while (true) {
        await context.progress({ status: describe(task), taskId: task.taskId, memberId: task.memberId })
        await publish(origin, task)
        if (task.finished) return show(task)
        if (Date.now() >= until) return show({ ...task, detail: '任务仍由 Concerto 执行，可以在原对话读取该任务的进展。' })
        const previousStage = nextStage(task)
        do {
          await delay(1_500, undefined, { signal: context.signal })
          task = await request('read', { origin, taskId: task.taskId }, context.signal)
          if (!task.ok) return show(task)
        } while (nextStage(task) === previousStage && Date.now() < until)
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'concerto_delegate_project_work',
        options: { codemode: false },
        description: 'Use when the user asks you to assign project implementation to another named Agent. Concerto uses the current project directory, asks the user for approval, runs the worker in an isolated Git worktree, and obtains independent review. One call returns progress and final delivery. Do not edit the files yourself, repeat the call, or poll with other tools.',
        input: inputSchema,
        async execute(input, context) {
          const messages = await ctx.session.context({ sessionID: context.sessionID })
          const source = [...messages].reverse().find((message) => message.type === 'user')
          if (!source) return show({ ok: false, detail: '找不到原厂对话里发起委派的用户消息。' })
          const origin = { sessionId: context.sessionID, messageId: source.id }
          const key = JSON.stringify(origin)
          if (originatingMessages.has(key)) {
            return show({ ok: true, duplicate: true, detail: '正在处理这条消息的委派。原工具调用将返回结果，无需再次发起。' })
          }
          originatingMessages.add(key)
          try {
            const prepared = await request('preview', { origin, input }, context.signal)
            if (!prepared.ok) return show(prepared)
            if (prepared.task) return await follow(origin, prepared.task, context)
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: 'tool', messageID: context.messageID, id: context.id },
              action: ACTION,
              resources: [`${prepared.projectName} · ${prepared.title} · ${prepared.memberId} → ${prepared.reviewerId}`],
              save: [],
              metadata: { objective: prepared.objective, acceptance: prepared.acceptance, directory },
            })
            const task = await request('start', { origin, input, confirmation: prepared.confirmation }, context.signal)
            return task.ok ? await follow(origin, task, context) : show(task)
          } finally {
            originatingMessages.delete(key)
          }
        },
      })
      editor.add({
        name: 'concerto_read_project_delivery',
        options: { codemode: false },
        description: 'Read the latest managed delivery in this OpenCode conversation when the user asks about a prior task. Do not poll this tool.',
        input: { type: 'object', additionalProperties: false, properties: {} },
        async execute(_input, context) {
          return show(await request('read', { origin: { sessionId: context.sessionID } }, context.signal))
        },
      })
    })

    // The native plugin may be reloaded while Concerto keeps running the task.
    const recover = async () => {
      while (!controller.signal.aborted) {
        let interval = 30_000
        try {
          const out = await request('recover', {})
          if (out.ok) {
            for (const { origin, task } of out.reports) {
              await publish(origin, task).catch(() => {})
            }
            if (out.reports.some(({ task }) => !task.finished)) interval = 4_000
          }
        } catch { /* Next cycle rereads the Hub endpoint after host restart. */ }
        await delay(interval, undefined, { signal: controller.signal, ref: false })
      }
    }
    recover().catch(() => {})
    return () => controller.abort()
  },
}
