/**
 * 窗口贴合契约（Phase 3 的占位实现，Phase 1 零副作用）。
 *
 * 目标形态：把外部桌面端窗口「嵌」进 Concerto 的承载区矩形。
 * Phase 3 才会用 Win32（SetParent / SetWindowPos）或 macOS 对应 API 实现；
 * 本文件只定义接口契约与内存态模拟，绝不调用真实窗口 API。
 *
 * 契约：
 *   dock({ windowId, hostRect, childRect }) -> { ok, docked, rect, simulated:true }
 *   undock(windowId)                        -> { ok, docked:false }
 *   layout(windowId)                        -> { ok, rect } | null
 *   list()                                  -> [{ windowId, rect, updatedAt }]
 *   capabilities()                          -> { supported:false, backend:'stub' }
 *
 * hostRect / childRect 均由 renderer 通过 getBoundingClientRect() 上报，
 * 单位是 CSS 像素；Phase 3 负责转换到物理像素并做 DPI 修正。
 */

const nowIso = () => new Date().toISOString()

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null
  const pick = (value) => (Number.isFinite(value) ? Math.round(value) : 0)
  return { x: pick(rect.x), y: pick(rect.y), width: pick(rect.width), height: pick(rect.height) }
}

export function createWindowDocker() {
  const docked = new Map()

  return {
    capabilities() {
      return {
        supported: false,
        backend: 'stub',
        phase: 3,
        detail: 'Phase 1 仅记录承载区矩形，不调用 Win32 SetParent / UIA',
      }
    },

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
      docked.set(id, record)
      return { ok: true, docked: true, simulated: true, record: { ...record } }
    },

    undock(windowId) {
      const id = typeof windowId === 'string' ? windowId.trim() : ''
      const existed = docked.delete(id)
      return { ok: true, docked: false, removed: existed }
    },

    layout(windowId) {
      const record = docked.get(String(windowId ?? ''))
      return record ? { ok: true, rect: { ...record.rect } } : null
    },

    list() {
      return [...docked.values()].map((record) => ({ ...record, rect: { ...record.rect }, hostRect: { ...record.hostRect } }))
    },
  }
}
