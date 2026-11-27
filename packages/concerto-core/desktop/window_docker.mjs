/**
 * 窗口贴合托管（Phase 3）。
 *
 * 窗口聚合只走 Win32 坐标贴合（SetWindowPos / ShowWindow / Z-order 协同），
 * 绝不使用 SetParent 强嵌外部 Electron 窗口——彻底规避黑屏、高 DPI 错位与中文 IME 失效。
 *
 * 兼容 Phase 1 契约（createWindowDocker() / dock / undock / layout / list / capabilities），
 * 新增：
 *   attachAgent({ agentId, pids, processNames, hostScreenRect, cssRect, scaleFactor })
 *   hideAllExcept(activeAgentId)
 *   syncHostBounds({ hostBounds, scaleFactor })
 *   restoreAll()
 *   detachAgent(agentId)
 *
 * hostScreenRect 是 Electron 主窗口内容区在屏幕上的 CSS 像素原点；cssRect 是承载区
 * 相对渲染页面的 CSS 像素矩形。物理像素 = round((hostOrigin + cssRect) * scaleFactor)。
 */

export const DOCK_WINDOW_PREFIX = 'agent:'
const DEFAULT_THROTTLE_MS = 24

const nowIso = () => new Date().toISOString()

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null
  const pick = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : null)
  const out = { x: pick(rect.x), y: pick(rect.y), width: pick(rect.width), height: pick(rect.height) }
  if (out.x === null || out.y === null || out.width === null || out.height === null) return null
  return out
}

function normalizeScale(value) {
  const scale = Number(value)
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

export function createWindowDocker({
  backend = 'auto',
  bridge = null,
  enabled = true,
  throttleMs = DEFAULT_THROTTLE_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const records = new Map()
  const attached = new Map()
  let lastHostBounds = null
  let lastScaleFactor = 1
  let lastSyncAt = 0
  let trailingTimer = null

  const bridgeReady = () => enabled && Boolean(bridge?.supported)

  const prune = (agentId) => {
    if (attached.delete(agentId)) return true
    return false
  }

  const physicalRectOf = (record) => {
    const originX = Number(lastHostBounds?.x ?? record.hostOrigin?.x ?? 0)
    const originY = Number(lastHostBounds?.y ?? record.hostOrigin?.y ?? 0)
    const scale = normalizeScale(record.scaleFactor ?? lastScaleFactor)
    const css = record.cssRect
    return {
      x: Math.round((originX + css.x) * scale),
      y: Math.round((originY + css.y) * scale),
      width: Math.round(css.width * scale),
      height: Math.round(css.height * scale),
    }
  }

  const positionOne = async (record, { restore = false } = {}) => {
    const rect = physicalRectOf(record)
    const out = await bridge.positionWindow({
      hwnd: record.hwnd,
      ...rect,
      restore,
      topMost: true,
    })
    if (!out?.ok) {
      if (['window_not_found', 'invalid'].includes(out?.code)) prune(record.agentId)
      return { ok: false, code: out?.code || 'position_failed', detail: out?.detail }
    }
    record.rect = out.window?.rect ? normalizeRect(out.window.rect) ?? rect : rect
    record.hostRect = { ...(lastHostBounds ?? record.hostOrigin ?? {}) }
    record.hidden = false
    record.updatedAt = nowIso()
    return { ok: true, rect: record.rect }
  }

  const docker = {
    capabilities() {
      const supported = bridgeReady()
      return {
        supported,
        backend: supported ? 'win32' : 'stub',
        phase: 3,
        dockMode: 'setwindowpos',
        setParent: false,
        throttleMs,
        bridge: bridge?.capabilities?.() ?? null,
        detail: supported
          ? 'Win32 坐标贴合：SetWindowPos 对齐，绝不 SetParent；切走时隐藏并由 restoreAll 还原原位置'
          : '当前平台或运行环境未启用 Win32 桥梁；仅记录承载区矩形（零副作用）',
      }
    },

    /* ---------------- Phase 1 兼容契约 ---------------- */

    dock({ windowId, hostRect, childRect } = {}) {
      const id = typeof windowId === 'string' ? windowId.trim() : ''
      if (!id) return { ok: false, code: 'invalid', detail: 'windowId required' }
      const host = normalizeRect(hostRect)
      const child = normalizeRect(childRect) ?? host
      if (!host) return { ok: false, code: 'invalid', detail: 'hostRect required' }
      const record = {
        windowId: id,
        rect: child,
        hostRect: host,
        dockedAt: nowIso(),
        updatedAt: nowIso(),
      }
      records.set(id, record)
      return { ok: true, docked: true, simulated: true, record: { ...record } }
    },

    undock(windowId) {
      const id = typeof windowId === 'string' ? windowId.trim() : ''
      const existed = records.delete(id)
      let detached = false
      if (id.startsWith(DOCK_WINDOW_PREFIX)) {
        const agentId = id.slice(DOCK_WINDOW_PREFIX.length)
        if (attached.has(agentId)) {
          detached = true
          Promise.resolve(docker.detachAgent(agentId)).catch(() => { /* 退出路径尽力而为 */ })
        }
      }
      return { ok: true, docked: false, removed: existed || detached }
    },

    layout(windowId) {
      const id = String(windowId ?? '')
      const record = records.get(id)
      if (record) return { ok: true, rect: { ...record.rect } }
      if (id.startsWith(DOCK_WINDOW_PREFIX)) {
        const live = attached.get(id.slice(DOCK_WINDOW_PREFIX.length))
        if (live) return { ok: true, rect: { ...live.rect }, attached: true }
      }
      return null
    },

    list() {
      const legacy = [...records.values()].map((record) => ({
        ...record,
        rect: { ...record.rect },
        hostRect: { ...record.hostRect },
      }))
      const live = [...attached.values()].map((record) => ({
        windowId: `${DOCK_WINDOW_PREFIX}${record.agentId}`,
        agentId: record.agentId,
        hwnd: record.hwnd,
        pid: record.pid,
        processName: record.processName,
        title: record.title,
        rect: { ...record.rect },
        originalRect: { ...record.originalRect },
        hostRect: { ...record.hostRect },
        cssRect: { ...record.cssRect },
        scaleFactor: record.scaleFactor,
        hidden: record.hidden === true,
        attached: true,
        dockedAt: record.dockedAt,
        updatedAt: record.updatedAt,
      }))
      return [...legacy, ...live]
    },

    /* ---------------- Phase 3：真实贴合 ---------------- */

    async attachAgent({
      agentId,
      pids = [],
      processNames = [],
      hostScreenRect = null,
      cssRect = null,
      rect = null,
      scaleFactor = 1,
    } = {}) {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      if (!id) return { ok: false, code: 'invalid', detail: 'agentId required' }
      if (!bridgeReady()) {
        return { ok: false, code: 'unsupported', detail: 'Win32 窗口贴合仅在 Electron 桌面运行且平台为 win32 时可用' }
      }
      const css = normalizeRect(rect ?? cssRect ?? hostScreenRect?.rect ?? null)
      if (!css) return { ok: false, code: 'invalid', detail: 'rect (CSS pixels) required' }
      const scale = normalizeScale(scaleFactor)
      const origin = {
        x: Number(hostScreenRect?.x ?? hostScreenRect?.origin?.x ?? lastHostBounds?.x ?? 0),
        y: Number(hostScreenRect?.y ?? hostScreenRect?.origin?.y ?? lastHostBounds?.y ?? 0),
      }
      if (hostScreenRect && Number.isFinite(Number(hostScreenRect.width))) {
        lastHostBounds = { x: origin.x, y: origin.y, width: Number(hostScreenRect.width), height: Number(hostScreenRect.height) }
      }
      lastScaleFactor = scale

      const previous = attached.get(id)
      let found = await bridge.findWindow({ pids, processNames })
      if ((!found?.ok || !found.window) && previous?.hwnd) {
        // 已被 hideAllExcept 隐藏的窗口不在可见顶层列表中；复核既有 hwnd 再重贴合。
        found = {
          ok: true,
          window: {
            hwnd: previous.hwnd,
            pid: previous.pid,
            processName: previous.processName,
            title: previous.title,
            rect: previous.originalRect,
            minimized: previous.originalMinimized,
          },
        }
      }
      if (!found?.ok || !found.window) {
        return { ok: false, code: found?.code || 'window_not_found', detail: found?.detail || '未找到目标桌面窗口' }
      }
      const physical = {
        x: Math.round((origin.x + css.x) * scale),
        y: Math.round((origin.y + css.y) * scale),
        width: Math.round(css.width * scale),
        height: Math.round(css.height * scale),
      }
      const positioned = await bridge.positionWindow({
        hwnd: found.window.hwnd,
        ...physical,
        restore: true,
        topMost: true,
      })
      if (!positioned?.ok) {
        if (previous && ['window_not_found', 'invalid'].includes(positioned?.code)) prune(id)
        return { ok: false, code: positioned?.code || 'position_failed', detail: positioned?.detail }
      }
      const record = {
        agentId: id,
        hwnd: found.window.hwnd,
        pid: found.window.pid,
        processName: found.window.processName,
        title: found.window.title,
        cssRect: { ...css },
        rect: positioned.window?.rect ? normalizeRect(positioned.window.rect) ?? physical : physical,
        originalRect: previous?.originalRect ?? found.window.rect ?? physical,
        originalMinimized: previous?.originalMinimized ?? found.window.minimized === true,
        hostOrigin: { ...origin },
        hostRect: lastHostBounds ? { ...lastHostBounds } : { x: origin.x, y: origin.y, width: 0, height: 0 },
        scaleFactor: scale,
        hidden: false,
        dockedAt: previous?.dockedAt ?? nowIso(),
        updatedAt: nowIso(),
      }
      attached.set(id, record)
      return {
        ok: true,
        docked: true,
        simulated: false,
        agentId: id,
        window: {
          hwnd: record.hwnd,
          pid: record.pid,
          processName: record.processName,
          title: record.title,
          rect: { ...record.rect },
        },
        rect: { ...record.rect },
        originalRect: { ...record.originalRect },
        scaleFactor: scale,
      }
    },

    async detachAgent(agentId, { restore = true } = {}) {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      const record = attached.get(id)
      if (!record) return { ok: true, docked: false, removed: false, agentId: id }
      let restored = false
      if (restore && bridgeReady()) {
        try {
          const out = await bridge.restoreWindow({ hwnd: record.hwnd, rect: record.originalRect })
          restored = Boolean(out?.ok)
        } catch { /* 窗口可能已被用户关闭：优雅清理即可 */ }
      }
      attached.delete(id)
      records.delete(`${DOCK_WINDOW_PREFIX}${id}`)
      return { ok: true, docked: false, removed: true, restored, agentId: id }
    },

    async hideAllExcept(activeAgentId) {
      const keep = typeof activeAgentId === 'string' ? activeAgentId.trim() : ''
      if (!bridgeReady()) return { ok: false, code: 'unsupported', active: keep || null, hidden: 0 }
      let hidden = 0
      for (const [agentId, record] of attached) {
        if (agentId === keep) {
          if (record.hidden) {
            const out = await positionOne(record, { restore: true })
            if (out.ok) record.hidden = false
          }
          continue
        }
        if (record.hidden) continue
        try {
          const out = await bridge.hideWindow({ hwnd: record.hwnd, mode: 'hide' })
          if (out?.ok) {
            record.hidden = true
            hidden += 1
          } else if (['window_not_found', 'invalid'].includes(out?.code)) {
            prune(agentId)
          }
        } catch {
          prune(agentId)
        }
      }
      return { ok: true, active: keep || null, hidden }
    },

    async syncHostBounds({ hostBounds, scaleFactor = 1 } = {}) {
      const bounds = normalizeRect(hostBounds)
      if (!bounds) return { ok: false, code: 'invalid', detail: 'hostBounds required' }
      lastHostBounds = { ...bounds }
      lastScaleFactor = normalizeScale(scaleFactor)
      if (!bridgeReady() || attached.size === 0) return { ok: true, updated: 0, scheduled: false, supported: bridgeReady() }

      const run = async () => {
        lastSyncAt = now()
        let updated = 0
        for (const [agentId, record] of attached) {
          record.scaleFactor = lastScaleFactor
          if (record.hidden) continue
          const out = await positionOne(record, { restore: false })
          if (out.ok) updated += 1
          else if (!attached.has(agentId)) continue
        }
        return updated
      }

      if (now() - lastSyncAt < throttleMs) {
        if (!trailingTimer) {
          trailingTimer = setTimer(() => {
            trailingTimer = null
            if (!bridgeReady() || attached.size === 0) return
            run().catch(() => { /* 贴合跟随尽力而为 */ })
          }, throttleMs)
          trailingTimer?.unref?.()
        }
        return { ok: true, updated: 0, scheduled: true, throttledMs: throttleMs }
      }
      const updated = await run()
      return { ok: true, updated, scheduled: false }
    },

    async restoreAll() {
      if (attached.size === 0) return { ok: true, restored: 0 }
      let restored = 0
      const entries = [...attached.values()]
      attached.clear()
      for (const record of entries) {
        try {
          const out = await bridge.restoreWindow({ hwnd: record.hwnd, rect: record.originalRect })
          if (out?.ok) restored += 1
        } catch { /* 用户已关闭窗口：无需还原 */ }
      }
      return { ok: true, restored }
    },

    updateCssRect(agentId, cssRect) {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      const record = attached.get(id)
      const css = normalizeRect(cssRect)
      if (!record || !css) return { ok: false, updated: false }
      record.cssRect = { ...css }
      record.updatedAt = nowIso()
      return { ok: true, updated: true, agentId: id, cssRect: { ...css } }
    },

    attachedAgentIds() {
      return [...attached.keys()]
    },

    attachedOf(agentId) {
      const record = attached.get(String(agentId ?? ''))
      return record ? { ...record, rect: { ...record.rect }, cssRect: { ...record.cssRect } } : null
    },

    disposeTimers() {
      if (trailingTimer) {
        clearTimer(trailingTimer)
        trailingTimer = null
      }
    },
  }

  return docker
}
