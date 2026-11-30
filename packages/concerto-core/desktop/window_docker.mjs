/**
 * 窗口贴合托管（Phase 3）。
 *
 * 支持经过验证的 Win32 子窗格嵌入，以及其他桌面端的独立窗口定位。
 *
 * 兼容 Phase 1 契约（createWindowDocker() / dock / undock / layout / list / capabilities），
 * 新增：
 *   attachAgent({ agentId, pids, processNames, hostScreenRect, cssRect, scaleFactor })
 *   hideAllExcept(activeAgentId) / setHostSuspended(suspended)
 *   syncHostBounds({ hostBounds, scaleFactor })
 *   restoreAll() / closeManagedWindows(launches)
 *   detachAgent(agentId)
 *
 * hostScreenRect 是 Electron 主窗口内容区在屏幕上的 CSS 像素原点；cssRect 是承载区
 * 相对渲染页面的 CSS 像素矩形。物理像素 = round((hostOrigin + cssRect) * scaleFactor)。
 */

import { setTimeout as delay } from 'node:timers/promises'
import { DESKTOP_WINDOW_WAIT_MS } from './agent_catalog.mjs'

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
  let hostHwnd = null
  let lastSyncAt = 0
  let trailingTimer = null
  let selectedAgentId
  let hostSuspended = false
  let closing = false
  let windowOperations = Promise.resolve()
  const attachRequests = new Map()
  const pendingExits = new Map()

  const canShow = (id) => !closing && !hostSuspended && (selectedAgentId === undefined || selectedAgentId === id)

  // Serialize native visibility changes. Window lookup may run independently and rechecks intent before moving anything.
  function runWindowOperation(operation) {
    const result = windowOperations.then(operation)
    windowOperations = result.catch(() => {})
    return result
  }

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

  const positionNative = (record, rect, restore) => {
    const host = hostHwnd ?? record.hostHwnd ?? null
    if (record.embedded) {
      return bridge.embedWindow({
        hwnd: record.hwnd,
        pid: record.pid,
        appUserModelId: record.appUserModelId,
        ...(record.executablePath ? { executablePath: record.executablePath } : {}),
        hostHwnd: host,
        hostPid: record.hostPid,
        x: Math.round(record.cssRect.x * record.scaleFactor),
        y: Math.round(record.cssRect.y * record.scaleFactor),
        width: rect.width,
        height: rect.height,
      })
    }
    return bridge.positionWindow({
      hwnd: record.hwnd,
      ...rect,
      restore,
      ...(host ? { hostHwnd: host } : {}),
    })
  }

  const positionOne = async (record, { restore = false } = {}) => {
    const rect = physicalRectOf(record)
    const out = await positionNative(record, rect, restore)
    if (!out?.ok) {
      if (['window_not_found', 'invalid', 'embed_failed'].includes(out?.code)) prune(record.agentId)
      return { ok: false, code: out?.code || 'position_failed', detail: out?.detail }
    }
    record.rect = out.window?.rect ? normalizeRect(out.window.rect) ?? rect : rect
    record.hostRect = { ...(lastHostBounds ?? record.hostOrigin ?? {}) }
    record.hidden = false
    record.updatedAt = nowIso()
    return { ok: true, rect: record.rect }
  }

  async function syncVisibility() {
    const active = hostSuspended ? null : selectedAgentId ?? null
    if (!bridgeReady()) return { ok: false, code: 'unsupported', active, hidden: 0 }
    let hidden = 0
    for (const [agentId, record] of attached) {
      if (closing) break
      if (canShow(agentId)) {
        if (record.hidden) await positionOne(record, { restore: true })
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
    return { ok: true, active, hidden }
  }

  const docker = {
    capabilities() {
      const supported = bridgeReady()
      return {
        supported,
        backend: supported ? 'win32' : 'stub',
        phase: 3,
        dockMode: 'setwindowpos',
        setParent: supported && typeof bridge.embedWindow === 'function',
        throttleMs,
        bridge: bridge?.capabilities?.() ?? null,
        detail: supported
          ? 'Codex 使用原生容器。其他桌面端按画布坐标定位。'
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
      appUserModelId = '',
      executablePath = '',
      hostScreenRect = null,
      cssRect = null,
      rect = null,
      scaleFactor = 1,
      hostHwnd: hostWindow = null,
      hostPid = null,
      embedded = false,
    } = {}) {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      if (!id) return { ok: false, code: 'invalid', detail: 'agentId required' }
      if (!bridgeReady()) {
        return { ok: false, code: 'unsupported', detail: 'Win32 窗口贴合仅在 Electron 桌面运行且平台为 win32 时可用' }
      }
      const inactive = { ok: false, code: 'inactive_canvas' }
      if (!canShow(id)) return inactive
      if (hostWindow && Number.isFinite(Number(hostWindow)) && Number(hostWindow) > 0) hostHwnd = Number(hostWindow)
      const desktopIdentity = appUserModelId ? { appUserModelId } : (executablePath ? { executablePath } : null)
      if (embedded && (!hostHwnd || !hostPid || !desktopIdentity)) return { ok: false, code: 'invalid_host' }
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

      const attempt = Symbol()
      attachRequests.set(id, attempt)
      const previous = attached.get(id)
      let found = await bridge.findWindow(desktopIdentity
        ? { ...desktopIdentity, previousHwnd: previous?.hwnd ?? null }
        : { pids, processNames })
      if (!desktopIdentity && (!found?.ok || !found.window) && previous?.hwnd) {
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
      return runWindowOperation(async () => {
        if (attachRequests.get(id) !== attempt || !canShow(id)) return inactive
        const physical = {
          x: Math.round((origin.x + css.x) * scale),
          y: Math.round((origin.y + css.y) * scale),
          width: Math.round(css.width * scale),
          height: Math.round(css.height * scale),
        }
        const sameWindow = previous?.hwnd === found.window.hwnd && previous?.pid === found.window.pid
        if (previous?.embedded && !sameWindow) {
          const result = await bridge.restoreWindow({ hwnd: previous.hwnd })
          if (!result?.ok && result?.code !== 'window_not_found') return { ok: false, code: 'detach_failed' }
        }
        const record = {
          agentId: id,
          hwnd: found.window.hwnd,
          pid: found.window.pid,
          processName: found.window.processName,
          processStart: found.window.processStart,
          appUserModelId,
          executablePath,
          embedded,
          hostPid,
          title: found.window.title,
          cssRect: { ...css },
          rect: physical,
          originalRect: (sameWindow ? previous.originalRect : found.window.rect) ?? physical,
          originalMinimized: sameWindow ? previous.originalMinimized : found.window.minimized === true,
          hostOrigin: { ...origin },
          hostRect: lastHostBounds ? { ...lastHostBounds } : { x: origin.x, y: origin.y, width: 0, height: 0 },
          hostHwnd: hostHwnd ?? null,
          scaleFactor: scale,
          hidden: false,
          dockedAt: previous?.dockedAt ?? nowIso(),
          updatedAt: nowIso(),
        }
        // A timed-out native call may have changed the parent. Keep its identity for safe shutdown.
        if (embedded) attached.set(id, record)
        const positioned = await positionNative(record, physical, true)
        if (!positioned?.ok) {
          if (['window_not_found', 'embed_failed'].includes(positioned?.code) || (!embedded && previous && positioned?.code === 'invalid')) prune(id)
          return { ok: false, code: positioned?.code || 'position_failed', detail: positioned?.detail }
        }
        record.rect = normalizeRect(positioned.window?.rect) ?? physical
        attached.set(id, record)
        if (!canShow(id)) return inactive
        return {
          ok: true,
          docked: true,
          simulated: false,
          embedded,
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
      })
    },

    async detachAgent(agentId, { restore = true } = {}) {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      attachRequests.delete(id)
      return runWindowOperation(async () => {
        if (closing) return { ok: false, code: 'closing' }
        const record = attached.get(id)
        if (!record) return { ok: true, docked: false, removed: false, agentId: id }
        let restored = false
        if (restore && bridgeReady()) {
          try {
            const out = await bridge.restoreWindow({ hwnd: record.hwnd, rect: record.originalRect })
            restored = Boolean(out?.ok)
          } catch { /* 窗口可能已被用户关闭：优雅清理即可 */ }
        }
        if (record.embedded && !restored) return { ok: false, code: 'detach_failed', agentId: id }
        attached.delete(id)
        records.delete(`${DOCK_WINDOW_PREFIX}${id}`)
        return { ok: true, docked: false, removed: true, restored, agentId: id }
      })
    },

    async hideAllExcept(activeAgentId) {
      selectedAgentId = typeof activeAgentId === 'string' ? activeAgentId.trim() || null : null
      return runWindowOperation(syncVisibility)
    },

    async setHostSuspended(suspended) {
      hostSuspended = suspended
      return runWindowOperation(syncVisibility)
    },

    async syncHostBounds({ hostBounds, scaleFactor = 1, hostHwnd: hostWindow = null } = {}) {
      const bounds = normalizeRect(hostBounds)
      if (!bounds) return { ok: false, code: 'invalid', detail: 'hostBounds required' }
      lastHostBounds = { ...bounds }
      lastScaleFactor = normalizeScale(scaleFactor)
      if (hostWindow && Number.isFinite(Number(hostWindow)) && Number(hostWindow) > 0) hostHwnd = Number(hostWindow)
      if (!bridgeReady() || attached.size === 0) return { ok: true, updated: 0, scheduled: false, supported: bridgeReady() }

      const run = () => runWindowOperation(async () => {
        lastSyncAt = now()
        let updated = 0
        for (const [agentId, record] of attached) {
          record.scaleFactor = lastScaleFactor
          if (hostHwnd) record.hostHwnd = hostHwnd
          if (record.hidden || !canShow(agentId)) continue
          const out = await positionOne(record, { restore: false })
          if (out.ok) updated += 1
          else if (!attached.has(agentId)) continue
        }
        return updated
      })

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
      return runWindowOperation(async () => {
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
      })
    },

    closeManagedWindows(launches = []) {
      closing = true
      docker.disposeTimers()
      return runWindowOperation(async () => {
        const released = new Set()
        for (const record of attached.values()) {
          if (!record.embedded) continue
          const result = await bridge.restoreWindow({ hwnd: record.hwnd }).catch(() => null)
          if (!result?.ok && result?.code !== 'window_not_found') {
            closing = false
            return { blocked: true, agentId: record.agentId }
          }
          record.embedded = false
          released.add(record.hwnd)
        }
        const seen = new Set()
        const requestedIdentities = new Set()
        let requested = 0
        let failed = 0
        const requestClose = async (window, target) => {
          if (seen.has(window.hwnd)) return
          seen.add(window.hwnd)
          try {
            const out = await bridge.closeWindow({ hwnd: window.hwnd, pid: window.pid, ...target })
            if (out?.ok) {
              requested += 1
              requestedIdentities.add(target.appUserModelId || window.pid)
              if (out.process) pendingExits.set(out.process.pid, out.process)
            } else if (out?.code === 'window_not_found' && window.processStart) {
              pendingExits.set(window.pid, { pid: window.pid, started: window.processStart })
            }
            else if (out?.code !== 'window_not_found') failed += 1
          } catch {
            failed += 1
          }
        }
        for (const record of attached.values()) {
          await requestClose(record, {
            appUserModelId: record.appUserModelId,
            processName: record.processName,
            ...(record.processStart ? { processStart: record.processStart } : {}),
            ...(record.executablePath ? { executablePath: record.executablePath } : {}),
            rect: released.has(record.hwnd) || record.originalMinimized ? null : record.originalRect,
          })
        }
        attached.clear()
        await Promise.all(launches.map(async ({ appUserModelId, pid, executablePath, isRunning, launchedAt }) => {
          if (requestedIdentities.has(appUserModelId || pid)) return
          const deadline = launchedAt + DESKTOP_WINDOW_WAIT_MS
          while (appUserModelId || isRunning()) {
            try {
              const found = await bridge.findWindow(appUserModelId ? { appUserModelId } : { pids: [pid] })
              if (found?.ok) {
                await requestClose(found.window, { appUserModelId, executablePath })
                return
              }
            } catch {
              break
            }
            if (now() >= deadline) break
            await delay(150)
          }
          if (!appUserModelId && isRunning() && executablePath) {
            if (!pendingExits.has(pid)) pendingExits.set(pid, { pid, executablePath })
          } else if (appUserModelId || isRunning()) failed += 1
        }))
        for (const [pid, target] of pendingExits) {
          const result = await bridge.quitProcess(target).catch(() => null)
          if (result?.ok) pendingExits.delete(pid)
          else failed += 1
        }
        return { requested, failed }
      })
    },

    cancelClose() {
      closing = false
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

    setHostHwnd(value) {
      const hwnd = Number(value)
      hostHwnd = Number.isFinite(hwnd) && hwnd > 0 ? hwnd : null
      return hostHwnd
    },

    getHostHwnd() {
      return hostHwnd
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
