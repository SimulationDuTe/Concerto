/**
 * Concerto 轻量桌面系统通知与柔和乐器提示音（零外部依赖，支持本地开关持久化）。
 */
const NOTIFY_PREFS_KEY = 'concerto:notify-prefs:v1'

export function readNotifyPrefs() {
  try {
    if (typeof localStorage === 'undefined') return { sound: false, desktop: false }
    const raw = JSON.parse(localStorage.getItem(NOTIFY_PREFS_KEY) || '{}')
    return {
      sound: raw?.sound === true,
      desktop: raw?.desktop === true,
    }
  } catch {
    return { sound: false, desktop: false }
  }
}

export function writeNotifyPrefs(next) {
  const normalized = {
    sound: Boolean(next?.sound),
    desktop: Boolean(next?.desktop),
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(NOTIFY_PREFS_KEY, JSON.stringify(normalized))
    }
  } catch { /* ignore */ }
  return normalized
}

/**
 * 使用 Web Audio API 合成极轻柔的乐团和弦提示音（C5->E5 结项，G4->D5 提醒）。
 * 在无音频上下文或浏览器禁止自动播放时静默跳过。
 */
export function playConcertoChime(kind = 'attention') {
  try {
    const AudioCtx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)
    if (!AudioCtx) return false
    const ctx = new AudioCtx()
    const notes = kind === 'complete' ? [523.25, 659.25, 783.99] : [392.0, 587.33]
    const now = ctx.currentTime
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(freq, now + idx * 0.11)
      gain.gain.setValueAtTime(0.0001, now + idx * 0.11)
      gain.gain.exponentialRampToValueAtTime(0.05, now + idx * 0.11 + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.34)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + idx * 0.11)
      osc.stop(now + idx * 0.11 + 0.36)
    })
    setTimeout(() => { try { ctx.close() } catch { /* ignore */ } }, 1000)
    return true
  } catch {
    return false
  }
}

export async function requestDesktopNotificationPermission() {
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return 'unsupported'
    if (window.Notification.permission === 'granted') return 'granted'
    if (window.Notification.permission === 'denied') return 'denied'
    return await window.Notification.requestPermission()
  } catch {
    return 'unsupported'
  }
}

export function sendDesktopNotification(title, body) {
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return false
    if (window.Notification.permission !== 'granted') return false
    new window.Notification(String(title || 'Concerto'), {
      body: String(body || ''),
      silent: true,
    })
    return true
  } catch {
    return false
  }
}
