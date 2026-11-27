/**
 * 旧测试脚手架的桥：把 `apply(ctx, config)` 映射到同步组装的桌面工作台应用。
 *
 * Phase 1 删除旧插件宿主后，测试不再直接调用插件 apply；这里保留同名入口，
 * 让仍然有价值的编排/连接器用例复用原有 `routes` + `tools` 断言写法：
 *   const srv = apply(ctx, { statePath, runtimePath })
 *   routes.get('/concerto/...')  /  tools.get('dispatch_task').execute(...)
 *
 * 差异：没有宿主会话控制器，`ctx.sessionController` 等不会被使用；
 * 依赖平台托管会话的用例在 Phase 1 已明确退役（见交付报告）。
 */
import { dirname } from 'node:path'
import { createDesktopApp } from '../../packages/concerto-core/desktop/desktop_server.mjs'

/**
 * 兼容层：旧用例把“会话带 preset”当作进入团队作用域的入口。
 * 桌面工作台只认显式绑定，这里在会话被读取时补一次绑定，
 * 让仍依赖该入口的编排用例保持原语义（每个会话一份独立 run + project）。
 * 成员级 preset（`team--w1`）不在此列，仍应返回 404。
 */
function bindPresetSessions(ctx, app) {
  const sessions = ctx?.sessions
  if (!sessions || typeof sessions.get !== 'function') return
  const originalGet = sessions.get.bind(sessions)
  sessions.get = (id) => {
    const session = originalGet(id)
    if (!session?.id) return session
    const preset = String(session.preset ?? '')
    if (preset === '' || preset.includes('--')) return session
    if (app.runtime.getBinding(session.id)) return session
    const record = app.store.getTeam(preset)
    if (!record) return session
    const team = record.team
    app.runtime.bindSession(session.id, `run-${session.id}`, {
      projectId: `project-${session.id}`,
      teamId: record.id,
      configVersion: record.version,
      teamName: record.name,
      commanderId: team.commander.id,
      commander: structuredClone(team.commander),
      members: structuredClone(team.members ?? []),
      requirePlanApproval: team.requirePlanApproval !== false,
      ...(session.header?.cwd ? { cwd: session.header.cwd } : {}),
    })
    return session
  }
}

export function apply(ctx, config = {}) {
  const stateDir = config.stateDir || (config.statePath ? dirname(config.statePath) : undefined)
  const app = createDesktopApp({
    ...(stateDir ? { stateDir } : {}),
    sessions: ctx?.sessions,
    logger: ctx?.logger ?? { info() {}, warn() {}, error() {} },
    config: {
      ...config,
      statePath: config.statePath,
      runtimePath: config.runtimePath,
    },
  })

  bindPresetSessions(ctx, app)

  for (const [path, handler] of app.routeMap) {
    ctx?.webServer?.register({ path, handler })
  }
  for (const definition of app.host.tools.all()) {
    ctx?.tools?.register(definition)
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => { app.dispose() })
  }
  return app
}
