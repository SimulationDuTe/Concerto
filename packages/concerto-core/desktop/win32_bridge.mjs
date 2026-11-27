/**
 * Windows 轻量 Win32 桥梁（Phase 3）。
 *
 * 设计约束：
 * - 零原生编译依赖：不引入 ffi-napi / robotjs / node-gyp；
 * - 常驻单进程 PowerShell + 一次性 Add-Type 内存 C# P/Invoke，NDJSON 行协议走 stdin/stdout；
 * - 按需懒启动，dispose() 干净回收进程；
 * - 非 win32 平台一律 { supported:false }，绝不尝试加载任何原生能力；
 * - 所有方法都接受注入 transport / exec，离线单测不会触碰真实窗口、键盘或剪贴板。
 *
 * 能力面（刻意保持最小）：
 *   findWindow / positionWindow / hideWindow / restoreWindow / getUserIdleMs / pasteAndSubmit
 *
 * pasteAndSubmit 的三道安全门全部在本文件内编排，任何一道不通过都诚实返回对应 code：
 *   1. window_mismatch         —— hwnd 所属进程名与 expectedProcessNames 不符；
 *   2. user_active_deferred    —— 用户在 idleThresholdMs 内有键鼠输入，等待 maxWaitIdleMs 后仍活跃；
 *   3. 剪贴板无痕还原          —— 快照原文本 → 写短词 → Ctrl+V + Enter → 150ms 内还原并归还前台窗口。
 *
 * 绝不调用 SetParent：窗口聚合只走 SetWindowPos / ShowWindow / Z-order 协同。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 常驻 PowerShell 助手脚本。String.raw 保留 C# 正则与转义；不要在此脚本里使用 `${`。 */
export const WIN32_HELPER_SCRIPT = String.raw`param([string]$RequestBase64 = '')

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

$source = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class ConcertoWin32 {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] public static extern bool CloseClipboard();
  [DllImport("user32.dll")] public static extern bool EmptyClipboard();
  [DllImport("user32.dll")] public static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint format, IntPtr mem);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr mem);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalFree(IntPtr mem);

  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

  public const uint CF_UNICODETEXT = 13;
  public const uint GMEM_MOVEABLE = 0x0002;
  public const uint KEYUP = 0x0002;

  public static IntPtr[] TopWindows() {
    System.Collections.Generic.List<IntPtr> list = new System.Collections.Generic.List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (IsWindowVisible(h) && GetWindowTextLength(h) > 0) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  public static string Title(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len <= 0) return "";
    StringBuilder sb = new StringBuilder(len + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }

  public static uint PidOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  public static bool Exists(IntPtr h) { return IsWindow(h); }
  public static bool Visible(IntPtr h) { return IsWindowVisible(h); }
  public static bool Minimized(IntPtr h) { return IsIconic(h); }

  public static int[] RectOf(IntPtr h) {
    RECT r;
    GetWindowRect(h, out r);
    return new int[] { r.Left, r.Top, r.Right, r.Bottom };
  }

  public static bool Place(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags) {
    return SetWindowPos(h, after, x, y, w, hh, flags);
  }

  public static bool ShowCmd(IntPtr h, int cmd) { return ShowWindow(h, cmd); }
  public static bool Focus(IntPtr h) { return SetForegroundWindow(h); }
  public static IntPtr Foreground() { return GetForegroundWindow(); }

  public static int IdleMs() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return -1;
    uint tick = unchecked((uint)Environment.TickCount);
    return (int)(tick - info.dwTime);
  }

  public static string ClipGet() {
    if (!OpenClipboard(IntPtr.Zero)) return null;
    try {
      IntPtr h = GetClipboardData(CF_UNICODETEXT);
      if (h == IntPtr.Zero) return null;
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) return null;
      try { return Marshal.PtrToStringUni(p); }
      finally { GlobalUnlock(h); }
    } finally { CloseClipboard(); }
  }

  public static bool ClipSet(string text) {
    if (text == null) text = "";
    if (!OpenClipboard(IntPtr.Zero)) return false;
    try {
      EmptyClipboard();
      int bytes = (text.Length + 1) * 2;
      IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes);
      if (h == IntPtr.Zero) return false;
      IntPtr p = GlobalLock(h);
      if (p == IntPtr.Zero) { GlobalFree(h); return false; }
      try {
        Marshal.Copy(text.ToCharArray(), 0, p, text.Length);
        Marshal.WriteInt16(p, text.Length * 2, 0);
      } finally { GlobalUnlock(h); }
      if (SetClipboardData(CF_UNICODETEXT, h) == IntPtr.Zero) { GlobalFree(h); return false; }
      return true;
    } finally { CloseClipboard(); }
  }

  public static bool ClipClear() {
    if (!OpenClipboard(IntPtr.Zero)) return false;
    try { return EmptyClipboard(); }
    finally { CloseClipboard(); }
  }

  private static void Tap(byte vk) {
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(12);
    keybd_event(vk, 0, KEYUP, UIntPtr.Zero);
    System.Threading.Thread.Sleep(12);
  }

  public static void SendCtrlV() {
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x56, 0, 0, UIntPtr.Zero);
    keybd_event(0x56, 0, KEYUP, UIntPtr.Zero);
    keybd_event(0x11, 0, KEYUP, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
  }

  public static void SendEnter() { Tap(0x0D); }

  public static void SendCtrlEnter() {
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x0D, 0, 0, UIntPtr.Zero);
    keybd_event(0x0D, 0, KEYUP, UIntPtr.Zero);
    keybd_event(0x11, 0, KEYUP, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
  }
}
'@

Add-Type -TypeDefinition $source -Language CSharp

function Get-WindowInfo([IntPtr]$hwnd) {
  $processId = [int][ConcertoWin32]::PidOf($hwnd)
  $proc = $null
  try { $proc = Get-Process -Id $processId -ErrorAction SilentlyContinue } catch { $proc = $null }
  $name = ''
  if ($null -ne $proc) { $name = ([string]$proc.ProcessName).ToLowerInvariant() }
  $rect = [ConcertoWin32]::RectOf($hwnd)
  $title = [ConcertoWin32]::Title($hwnd)
  if ($title.Length -gt 200) { $title = $title.Substring(0, 200) }
  return [ordered]@{
    hwnd = [int64]$hwnd
    pid = $processId
    processName = $name
    title = $title
    rect = [ordered]@{
      x = [int]$rect[0]
      y = [int]$rect[1]
      width = [int]($rect[2] - $rect[0])
      height = [int]($rect[3] - $rect[1])
    }
    minimized = [bool][ConcertoWin32]::Minimized($hwnd)
    visible = [bool][ConcertoWin32]::Visible($hwnd)
  }
}

function ConvertTo-Hwnd([object]$value) {
  if ($null -eq $value) { return [IntPtr]::Zero }
  return [IntPtr][int64]$value
}

$script:done = $false

function Invoke-ConcertoRequest([object]$req) {
  $method = [string]$req.method
  $p = $req.params
  switch ($method) {
    'ping' { return @{ ok = $true; pid = $PID; platform = 'win32' } }

    'findWindow' {
      $wantedPids = @()
      if ($null -ne $p.pids) { foreach ($item in @($p.pids)) { $wantedPids += [int]$item } }
      $names = @()
      if ($null -ne $p.processNames) {
        foreach ($item in @($p.processNames)) {
          if ($null -ne $item -and ([string]$item).Trim().Length -gt 0) {
            $names += (([string]$item).Trim().ToLowerInvariant() -replace '\.exe$', '')
          }
        }
      }
      if ($wantedPids.Count -eq 0 -and $names.Count -eq 0) {
        return @{ ok = $false; code = 'window_not_found'; detail = 'pids or processNames required' }
      }
      $best = $null
      $bestArea = -1
      foreach ($hwnd in [ConcertoWin32]::TopWindows()) {
        $info = Get-WindowInfo $hwnd
        if ($info.rect.width -le 0 -or $info.rect.height -le 0) { continue }
        $hit = $false
        if ($wantedPids.Count -gt 0 -and ($wantedPids -contains [int]$info.pid)) { $hit = $true }
        if (-not $hit -and $names.Count -gt 0 -and ($names -contains [string]$info.processName)) { $hit = $true }
        if (-not $hit) { continue }
        $area = [int]$info.rect.width * [int]$info.rect.height
        if ($area -gt $bestArea) { $bestArea = $area; $best = $info }
      }
      if ($null -eq $best) { return @{ ok = $false; code = 'window_not_found' } }
      return @{ ok = $true; window = $best }
    }

    'windowIdentity' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      $info = Get-WindowInfo $hwnd
      return @{ ok = $true; window = $info }
    }

    'positionWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      if ($null -ne $p.restore -and $p.restore -ne $false) {
        if ([ConcertoWin32]::Minimized($hwnd)) { [void][ConcertoWin32]::ShowCmd($hwnd, 9) }
      }
      $after = [IntPtr]::Zero
      $flags = [uint32](0x0010 -bor 0x0040 -bor 0x0200)
      if ($p.topMost -eq $true) {
        $after = [IntPtr](-1)
      } elseif ($null -ne $p.insertAfterHwnd) {
        $after = ConvertTo-Hwnd $p.insertAfterHwnd
      } else {
        $flags = [uint32]($flags -bor 0x0004)
      }
      $ok = [ConcertoWin32]::Place($hwnd, $after, [int]$p.x, [int]$p.y, [int]$p.width, [int]$p.height, $flags)
      return @{ ok = [bool]$ok; window = (Get-WindowInfo $hwnd) }
    }

    'hideWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      $mode = 'hide'
      if ($null -ne $p.mode) { $mode = [string]$p.mode }
      $cmd = 0
      if ($mode -eq 'minimize') { $cmd = 2 }
      $ok = [ConcertoWin32]::ShowCmd($hwnd, $cmd)
      return @{ ok = [bool]$ok; mode = $mode; hwnd = [int64]$hwnd }
    }

    'restoreWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      [void][ConcertoWin32]::ShowCmd($hwnd, 9)
      if ($null -ne $p.rect) {
        $flags = [uint32](0x0010 -bor 0x0040 -bor 0x0200 -bor 0x0004)
        [void][ConcertoWin32]::Place($hwnd, [IntPtr]::Zero, [int]$p.rect.x, [int]$p.rect.y, [int]$p.rect.width, [int]$p.rect.height, $flags)
      }
      return @{ ok = $true; window = (Get-WindowInfo $hwnd) }
    }

    'getUserIdleMs' {
      return @{ ok = $true; idleMs = [int][ConcertoWin32]::IdleMs() }
    }

    'clipboardGet' {
      $text = [ConcertoWin32]::ClipGet()
      return @{ ok = $true; text = $text }
    }

    'clipboardSet' {
      $value = ''
      if ($null -ne $p.text) { $value = [string]$p.text }
      return @{ ok = [bool][ConcertoWin32]::ClipSet($value) }
    }

    'clipboardClear' {
      return @{ ok = [bool][ConcertoWin32]::ClipClear() }
    }

    'getForegroundWindow' {
      $hwnd = [ConcertoWin32]::Foreground()
      return @{ ok = $true; hwnd = [int64]$hwnd }
    }

    'focusWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero) { return @{ ok = $false; code = 'window_not_found' } }
      return @{ ok = [bool][ConcertoWin32]::Focus($hwnd); hwnd = [int64]$hwnd }
    }

    'sendKeys' {
      $keys = 'enter'
      if ($null -ne $p.keys) { $keys = ([string]$p.keys).ToLowerInvariant() }
      if ($keys -eq 'ctrl+v') { [ConcertoWin32]::SendCtrlV() }
      elseif ($keys -eq 'ctrl+enter') { [ConcertoWin32]::SendCtrlEnter() }
      else { [ConcertoWin32]::SendEnter() }
      return @{ ok = $true; keys = $keys }
    }

    'shutdown' {
      $script:done = $true
      return @{ ok = $true }
    }

    default { return @{ ok = $false; code = 'unknown_method'; detail = $method } }
  }
}

if ($RequestBase64.Length -gt 0) {
  $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($RequestBase64))
  $req = $json | ConvertFrom-Json
  $result = $null
  $id = $null
  try {
    $id = $req.id
    $result = Invoke-ConcertoRequest $req
    $response = @{ id = $id; result = $result }
  } catch {
    $response = @{ id = $id; error = @{ message = [string]$_.Exception.Message } }
  }
  [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 12))
  [Console]::Out.Flush()
  exit 0
}

while (-not $script:done) {
  $line = $null
  try { $line = [Console]::In.ReadLine() } catch { break }
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $result = Invoke-ConcertoRequest $req
    $response = @{ id = $id; result = $result }
  } catch {
    $response = @{ id = $id; error = @{ message = [string]$_.Exception.Message } }
  }
  [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 12))
  [Console]::Out.Flush()
}
`

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const normalizeProcessName = (name) => String(name ?? '').trim().toLowerCase().replace(/\.exe$/, '')

/** 常驻 PowerShell 进程 transport：懒启动，NDJSON 行协议，退出时回收。 */
export function createProcessTransport({
  spawn = nodeSpawn,
  powershellPath = 'powershell.exe',
  script = WIN32_HELPER_SCRIPT,
  requestTimeoutMs = 8000,
  logger = null,
} = {}) {
  let child = null
  let buffer = ''
  let nextId = 1
  let disposed = false
  let scriptDir = ''
  let scriptPath = ''
  const pending = new Map()

  const failAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  const ensure = () => {
    if (disposed) throw new Error('win32 bridge transport disposed')
    if (child) return child
    scriptDir = mkdtempSync(join(tmpdir(), 'concerto-win32-'))
    scriptPath = join(scriptDir, 'concerto-win32-helper.ps1')
    writeFileSync(scriptPath, script, 'utf8')
    child = spawn(powershellPath, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '').trim()
        buffer = buffer.slice(index + 1)
        if (line) handleLine(line)
        index = buffer.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) logger?.warn?.(`[win32-bridge] ${text.slice(0, 400)}`)
    })
    child.on('exit', (code) => {
      const error = new Error(`win32 bridge exited (${code})`)
      child = null
      failAll(error)
    })
    child.on('error', (error) => {
      child = null
      failAll(error)
    })
    return child
  }

  const handleLine = (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    const entry = pending.get(String(message.id))
    if (!entry) return
    pending.delete(String(message.id))
    clearTimeout(entry.timer)
    if (message.error) {
      entry.reject(new Error(message.error.message || 'win32 bridge error'))
      return
    }
    entry.resolve(message.result)
  }

  const request = (method, params = {}) => new Promise((resolve, reject) => {
    let proc
    try { proc = ensure() } catch (error) {
      reject(error)
      return
    }
    const id = String(nextId++)
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`win32 bridge timeout: ${method}`))
    }, requestTimeoutMs)
    timer.unref?.()
    pending.set(id, { resolve, reject, timer })
    try {
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    } catch (error) {
      pending.delete(id)
      clearTimeout(timer)
      reject(error)
    }
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    const proc = child
    if (proc) {
      try { proc.stdin.write(`${JSON.stringify({ id: 'bye', method: 'shutdown', params: {} })}\n`) } catch { /* ignore */ }
      try { proc.stdin.end() } catch { /* ignore */ }
      const killTimer = setTimeout(() => {
        try { proc.kill() } catch { /* ignore */ }
      }, 400)
      killTimer.unref?.()
    }
    child = null
    failAll(new Error('win32 bridge disposed'))
    if (scriptDir) {
      try { rmSync(scriptDir, { recursive: true, force: true }) } catch { /* ignore */ }
      scriptDir = ''
    }
  }

  return {
    kind: 'process',
    request,
    dispose,
    get pid() { return child?.pid ?? null },
  }
}

/** exec 注入版 transport：每次请求一次性执行 powershell -File script -RequestBase64，便于受限环境或单测。 */
export function createExecTransport({ exec, powershellPath = 'powershell.exe', script = WIN32_HELPER_SCRIPT, requestTimeoutMs = 15000 } = {}) {
  if (typeof exec !== 'function') throw new Error('createExecTransport requires exec')
  let scriptDir = ''
  let scriptPath = ''
  let disposed = false
  const ensureScript = () => {
    if (scriptPath) return scriptPath
    scriptDir = mkdtempSync(join(tmpdir(), 'concerto-win32-exec-'))
    scriptPath = join(scriptDir, 'concerto-win32-helper.ps1')
    writeFileSync(scriptPath, script, 'utf8')
    return scriptPath
  }
  return {
    kind: 'exec',
    async request(method, params = {}) {
      if (disposed) throw new Error('win32 exec transport disposed')
      const payload = Buffer.from(JSON.stringify({ id: String(Date.now()), method, params }), 'utf8').toString('base64')
      const target = ensureScript()
      const command = `"${powershellPath}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${target}" -RequestBase64 ${payload}`
      const out = await exec(command, { timeout: requestTimeoutMs })
      if (!out || out.ok === false || (out.code !== undefined && out.code !== 0)) {
        throw new Error(out?.stderr || out?.detail || 'powershell exec failed')
      }
      const text = String(out.stdout ?? '').trim()
      const line = text.split(/\r?\n/).filter(Boolean).pop()
      if (!line) throw new Error('empty win32 exec response')
      const message = JSON.parse(line)
      if (message.error) throw new Error(message.error.message || 'win32 exec error')
      return message.result
    },
    dispose() {
      disposed = true
      if (scriptDir) {
        try { rmSync(scriptDir, { recursive: true, force: true }) } catch { /* ignore */ }
        scriptDir = ''
      }
    },
  }
}

/**
 * 创建 Win32 桥梁。
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform] 默认 process.platform
 * @param {object} [options.transport] 注入 transport（离线单测首选）
 * @param {Function} [options.spawn] 注入 child_process.spawn
 * @param {Function} [options.exec] 注入一次性 exec（无 transport 时使用）
 * @param {Function} [options.sleep] 注入 sleep，默认 setTimeout
 * @param {Function} [options.now] 注入时钟，默认 Date.now
 * @param {number} [options.requestTimeoutMs]
 */
export function createWin32Bridge({
  platform = process.platform,
  transport = null,
  spawn = nodeSpawn,
  exec = null,
  sleep = defaultSleep,
  now = Date.now,
  requestTimeoutMs = 8000,
  logger = null,
} = {}) {
  const isWindows = platform === 'win32'
  let active = transport
  if (!active && isWindows) {
    active = typeof exec === 'function'
      ? createExecTransport({ exec, requestTimeoutMs: Math.max(requestTimeoutMs, 15000) })
      : createProcessTransport({ spawn, requestTimeoutMs, logger })
  }
  const supported = Boolean(isWindows && active)

  const call = async (method, params = {}) => {
    if (!supported || !active) return { ok: false, code: 'unsupported', detail: 'win32 bridge unavailable on this platform' }
    const out = await active.request(method, params)
    return out ?? { ok: false, code: 'empty_response' }
  }

  const bridge = {
    supported,
    platform,
    capabilities() {
      return {
        supported,
        backend: supported ? 'win32-bridge' : 'unsupported',
        platform,
        transport: active?.kind ?? null,
        persistent: active?.kind === 'process',
      }
    },

    async ping() {
      return call('ping')
    },

    async findWindow({ pids = [], processNames = [] } = {}) {
      const pidList = Array.isArray(pids) ? pids.map((value) => Number(value)).filter(Number.isInteger) : []
      const nameList = Array.isArray(processNames) ? processNames.map((value) => String(value).trim()).filter(Boolean) : []
      if (pidList.length === 0 && nameList.length === 0) {
        return { ok: false, code: 'window_not_found', detail: 'pids or processNames required' }
      }
      return call('findWindow', { pids: pidList, processNames: nameList })
    },

    async positionWindow({ hwnd, x, y, width, height, restore = true, topMost = false, insertAfterHwnd = null } = {}) {
      if (!Number.isFinite(Number(hwnd)) || Number(hwnd) <= 0) return { ok: false, code: 'invalid', detail: 'hwnd required' }
      if (![x, y, width, height].every((value) => Number.isFinite(Number(value)))) {
        return { ok: false, code: 'invalid', detail: 'x/y/width/height must be finite numbers' }
      }
      return call('positionWindow', {
        hwnd: Number(hwnd),
        x: Math.round(Number(x)),
        y: Math.round(Number(y)),
        width: Math.round(Number(width)),
        height: Math.round(Number(height)),
        restore: restore !== false,
        topMost: topMost === true,
        ...(insertAfterHwnd ? { insertAfterHwnd: Number(insertAfterHwnd) } : {}),
      })
    },

    async hideWindow({ hwnd, mode = 'hide' } = {}) {
      if (!Number.isFinite(Number(hwnd)) || Number(hwnd) <= 0) return { ok: false, code: 'invalid', detail: 'hwnd required' }
      return call('hideWindow', { hwnd: Number(hwnd), mode: mode === 'minimize' ? 'minimize' : 'hide' })
    },

    async restoreWindow({ hwnd, rect = null } = {}) {
      if (!Number.isFinite(Number(hwnd)) || Number(hwnd) <= 0) return { ok: false, code: 'invalid', detail: 'hwnd required' }
      return call('restoreWindow', { hwnd: Number(hwnd), ...(rect ? { rect } : {}) })
    },

    async getUserIdleMs() {
      const out = await call('getUserIdleMs')
      if (!out?.ok) return out
      return { ok: true, idleMs: Number(out.idleMs) }
    },

    /**
     * 三道安全门的底层粘贴提交。绝不强抢用户输入，也绝不留痕覆盖用户剪贴板。
     */
    async pasteAndSubmit({
      hwnd,
      expectedProcessNames = [],
      text,
      idleThresholdMs = 800,
      maxWaitIdleMs = 3000,
      submitKey = 'enter',
    } = {}) {
      if (!supported) return { ok: false, code: 'unsupported' }
      if (!Number.isFinite(Number(hwnd)) || Number(hwnd) <= 0) return { ok: false, code: 'window_not_found' }
      const payload = typeof text === 'string' ? text : ''
      if (!payload.trim()) return { ok: false, code: 'invalid', detail: 'text required' }

      const expected = new Set((Array.isArray(expectedProcessNames) ? expectedProcessNames : [])
        .map(normalizeProcessName).filter(Boolean))
      if (expected.size === 0) return { ok: false, code: 'window_mismatch', detail: 'expectedProcessNames required' }

      // 安全门 1：身份核验
      const identity = await call('windowIdentity', { hwnd: Number(hwnd) })
      if (!identity?.ok || !identity.window) return { ok: false, code: 'window_not_found' }
      const actualName = normalizeProcessName(identity.window.processName)
      if (!expected.has(actualName)) {
        return {
          ok: false,
          code: 'window_mismatch',
          detail: `window ${hwnd} belongs to "${actualName}", expected ${[...expected].join(' / ')}`,
          expected: [...expected],
          actual: actualName,
        }
      }

      // 安全门 2：防抢打字（用户空闲才动手）
      const startedAt = now()
      const deadline = startedAt + Math.max(0, Number(maxWaitIdleMs) || 0)
      const threshold = Math.max(0, Number(idleThresholdMs) || 0)
      let idleMs = -1
      for (;;) {
        const idle = await call('getUserIdleMs')
        if (!idle?.ok) return { ok: false, code: 'bridge_error', detail: idle?.detail || 'idle probe failed' }
        idleMs = Number(idle.idleMs)
        if (idleMs >= threshold) break
        const remaining = deadline - now()
        if (remaining <= 0) {
          return {
            ok: false,
            code: 'user_active_deferred',
            detail: `user input ${idleMs}ms ago; deferred instead of stealing keystrokes`,
            idleMs,
          }
        }
        await sleep(Math.min(100, Math.max(20, remaining)))
      }
      const waitedMs = Math.max(0, now() - startedAt)

      // 安全门 3：剪贴板快照 → 粘贴 → 还原
      let snapshotText = null
      let hasTextSnapshot = false
      let previousForeground = 0
      let clipboardRestored = false
      try {
        const snapshot = await call('clipboardGet')
        if (snapshot?.ok) {
          hasTextSnapshot = typeof snapshot.text === 'string'
          snapshotText = hasTextSnapshot ? snapshot.text : null
        }
        const foreground = await call('getForegroundWindow')
        if (foreground?.ok && Number(foreground.hwnd) > 0) previousForeground = Number(foreground.hwnd)

        const written = await call('clipboardSet', { text: payload })
        if (!written?.ok) return { ok: false, code: 'clipboard_failed', detail: 'cannot write clipboard' }

        const focused = await call('focusWindow', { hwnd: Number(hwnd) })
        if (!focused?.ok) return { ok: false, code: 'focus_failed', detail: 'cannot focus target window' }
        await sleep(20)

        const paste = await call('sendKeys', { keys: 'ctrl+v' })
        if (!paste?.ok) return { ok: false, code: 'paste_failed' }
        const submit = await call('sendKeys', { keys: submitKey === 'ctrl+enter' ? 'ctrl+enter' : 'enter' })
        if (!submit?.ok) return { ok: false, code: 'submit_failed' }

        await sleep(150)
        if (hasTextSnapshot) clipboardRestored = Boolean((await call('clipboardSet', { text: snapshotText }))?.ok)
        if (previousForeground > 0 && previousForeground !== Number(hwnd)) {
          await call('focusWindow', { hwnd: previousForeground })
        }
        return {
          ok: true,
          submitted: true,
          processName: actualName,
          waitedMs,
          idleMs,
          clipboardRestored,
        }
      } catch (error) {
        if (hasTextSnapshot) {
          try { await call('clipboardSet', { text: snapshotText }) } catch { /* ignore */ }
        }
        return { ok: false, code: 'bridge_error', detail: String(error?.message || error) }
      }
    },

    dispose() {
      try { active?.dispose?.() } catch { /* ignore */ }
      active = null
    },
  }
  return bridge
}
