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
 * 已验证的桌面端可嵌入原生子窗格。其余端使用独立窗口定位。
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
using System.Threading;

public static class ConcertoWin32 {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  private delegate void WinEventProc(IntPtr hook, uint evt, IntPtr window, int obj, int childId, uint thread, uint time);
  private delegate void TimerProc(IntPtr window, uint message, UIntPtr timer, uint time);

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
  [DllImport("user32.dll", SetLastError = true)] private static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr window);
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetParent(IntPtr window, IntPtr parent);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
  [DllImport("user32.dll")] private static extern bool GetWindowPlacement(IntPtr window, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] private static extern bool SetWindowPlacement(IntPtr window, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] private static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
  [DllImport("user32.dll")] private static extern int SetThreadDpiHostingBehavior(int behavior);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string cls, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern int GetMessage(out MSG message, IntPtr window, uint min, uint max);
  [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG message);
  [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref MSG message);
  [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc callback, uint pid, uint thread, uint flags);
  [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr window);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref POINT point);
  [DllImport("user32.dll")] private static extern bool RedrawWindow(IntPtr window, IntPtr rect, IntPtr region, uint flags);
  [DllImport("user32.dll")] private static extern IntPtr SetFocus(IntPtr window);
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint attach, uint attachTo, bool isAttach);
  [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] private static extern UIntPtr SetTimer(IntPtr window, UIntPtr id, uint interval, TimerProc callback);
  [DllImport("user32.dll")] private static extern bool KillTimer(IntPtr window, UIntPtr id);
  [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDPIAware();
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
  [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder appId);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmRegisterResources(uint session, uint fileCount, string[] files, uint processCount, [In] RestartProcess[] processes, uint serviceCount, string[] services);
  [DllImport("rstrtmgr.dll")] private static extern int RmShutdown(uint session, uint flags, IntPtr progress);
  [DllImport("rstrtmgr.dll")] private static extern int RmEndSession(uint session);

  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  private struct POINT { public int X, Y; }
  private struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public POINT point; public uint lPrivate; }
  private struct WINDOWPLACEMENT { public uint length, flags, show; public POINT min, max; public RECT normal; }
  private struct GUITHREADINFO {
    public uint size, flags;
    public IntPtr active, focus, capture, menuOwner, moveSize, caret;
    public RECT caretRect;
  }
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  private struct RestartProcess { public int pid; public uint startedLow, startedHigh; }

  public static int QuitDesktopProcess(int pid, long started) {
    uint session;
    int status = RmStartSession(out session, 0, new StringBuilder(33));
    if (status != 0) return status;
    try {
      var identity = new[] { new RestartProcess { pid = pid, startedLow = (uint)started, startedHigh = (uint)(started >> 32) } };
      status = RmRegisterResources(session, 0, null, 1, identity, 0, null);
      // Register only the Agent process and allow it to decline a normal shutdown.
      return status == 0 ? RmShutdown(session, 0, IntPtr.Zero) : status;
    } finally { RmEndSession(session); }
  }

  public const uint CF_UNICODETEXT = 13;
  public const uint GMEM_MOVEABLE = 0x0002;
  public const uint KEYUP = 0x0002;

  // Z-order and SetWindowPos constants; never pin external windows with HWND_TOPMOST.
  public static readonly IntPtr HWND_TOP = IntPtr.Zero;
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
  public const uint SWP_FRAMECHANGED = 0x0020;
  public const uint SWP_SHOWWINDOW = 0x0040;
  public const uint SWP_NOOWNERZORDER = 0x0200;

  public sealed class EmbeddedWindow {
    private readonly IntPtr child;
    private readonly IntPtr host;
    private readonly uint pid;
    private readonly IntPtr originalStyle, originalExStyle;
    private WINDOWPLACEMENT originalPlacement;
    private IntPtr pane;
    private uint paneThread;
    private readonly WinEventProc onLocationChanged;
    private readonly WinEventProc onInputEvent;
    private readonly TimerProc restoreFocus;
    private IntPtr lastFocus;
    private IntPtr pendingFocus;
    private static readonly UIntPtr FocusTimer = new UIntPtr(1);

    public EmbeddedWindow(IntPtr child, IntPtr host) {
      this.child = child;
      this.host = host;
      pid = PidOf(child);
      onLocationChanged = OnLocationChanged;
      onInputEvent = OnInputEvent;
      restoreFocus = RestoreFocus;
      if (GetParent(child) != IntPtr.Zero) throw new InvalidOperationException("Expected a top-level window");
      originalStyle = GetWindowLongPtr(child, -16);
      originalExStyle = GetWindowLongPtr(child, -20);
      originalPlacement.length = (uint)Marshal.SizeOf(typeof(WINDOWPLACEMENT));
      if (!GetWindowPlacement(child, ref originalPlacement)) throw new InvalidOperationException("GetWindowPlacement failed");

      // The helper owns this native pane and its message pump. The Electron UI thread does not host the pipe calls.
      using (var ready = new ManualResetEventSlim()) {
        new Thread(delegate() {
          try {
            paneThread = GetCurrentThreadId();
            SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(host));
            SetThreadDpiHostingBehavior(1);
            pane = CreateWindowEx(0, "STATIC", "", 0x46000000, 0, 0, 1, 1, host, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
          } finally { ready.Set(); }
          if (pane == IntPtr.Zero) return;
          IntPtr hook = SetWinEventHook(0x800B, 0x800B, IntPtr.Zero, onLocationChanged, pid, 0, 0);
          IntPtr closeHook = SetWinEventHook(0x8001, 0x8001, IntPtr.Zero, onLocationChanged, pid, 0, 0);
          IntPtr foregroundHook = SetWinEventHook(3, 3, IntPtr.Zero, onInputEvent, 0, 0, 0);
          IntPtr focusHook = SetWinEventHook(0x8005, 0x8005, IntPtr.Zero, onInputEvent, 0, 0, 0);
          MSG msg;
          while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
          }
          if (hook != IntPtr.Zero) UnhookWinEvent(hook);
          if (closeHook != IntPtr.Zero) UnhookWinEvent(closeHook);
          if (foregroundHook != IntPtr.Zero) UnhookWinEvent(foregroundHook);
          if (focusHook != IntPtr.Zero) UnhookWinEvent(focusHook);
          DestroyWindow(pane);
        }) { IsBackground = true }.Start();
        ready.Wait();
      }
      if (pane == IntPtr.Zero) throw new InvalidOperationException("Could not create a native pane");
    }

    public bool Attach(int x, int y, int width, int height) {
      if (IsIconic(child)) ShowWindow(child, 9);
      ShowWindow(child, 0);
      uint style = unchecked((uint)originalStyle.ToInt64());
      uint exStyle = unchecked((uint)originalExStyle.ToInt64());
      SetWindowLongPtr(child, -16, new IntPtr(unchecked((int)((style & ~0xB1CF0000u) | 0x44000000u))));
      SetWindowLongPtr(child, -20, new IntPtr(unchecked((int)(exStyle & ~0x00040000u))));
      SetParent(child, pane);
      return GetParent(child) == pane && Position(x, y, width, height, true);
    }

    public bool Layout(int x, int y, int width, int height) {
      return Position(x, y, width, height, false);
    }

    private static bool HasVisibleStyle(IntPtr window) {
      return (GetWindowLongPtr(window, -16).ToInt64() & 0x10000000) != 0;
    }

    private static bool MoveIfNeeded(IntPtr window, IntPtr parent, int x, int y, int width, int height, bool updateFrame) {
      POINT origin = new POINT();
      RECT rect;
      if (!ClientToScreen(parent, ref origin) || !GetWindowRect(window, out rect)) return false;
      bool visible = HasVisibleStyle(window);
      bool sized = rect.Right - rect.Left == width && rect.Bottom - rect.Top == height;
      bool positioned = rect.Left == origin.X + x && rect.Top == origin.Y + y;
      if (visible && sized && positioned && !updateFrame) return true;
      uint flags = SWP_NOACTIVATE | (visible ? SWP_NOZORDER : SWP_SHOWWINDOW);
      if (updateFrame) flags |= SWP_FRAMECHANGED;
      return SetWindowPos(window, HWND_TOP, x, y, width, height, flags);
    }

    private bool Position(int x, int y, int width, int height, bool updateFrame) {
      if (!IsWindow(child) || PidOf(child) != pid || GetParent(child) != pane) return false;
      bool reveal = !HasVisibleStyle(pane);
      if (!MoveIfNeeded(pane, host, x, y, width, height, false) ||
          !MoveIfNeeded(child, pane, 0, 0, width, height, updateFrame)) return false;
      if (reveal) Repaint();
      return true;
    }

    public void Hide() { ShowWindow(pane, 0); }

    private bool OwnsFocus(IntPtr window) { return window == child || IsChild(child, window); }
    private bool HostIsForeground() {
      IntPtr foreground = GetForegroundWindow();
      return foreground == host || GetAncestor(foreground, 2) == host;
    }

    private static IntPtr ForegroundFocus() {
      var info = new GUITHREADINFO();
      info.size = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
      return GetGUIThreadInfo(0, ref info) ? info.focus : IntPtr.Zero;
    }

    // Request paint without changing activation or restarting the foreign window's frame.
    private void Repaint() { RedrawWindow(child, IntPtr.Zero, IntPtr.Zero, 0x0081); }

    private bool ClickOutsidePane() {
      if (GetAsyncKeyState(1) >= 0 && GetAsyncKeyState(2) >= 0) return false;
      POINT cursor;
      RECT bounds;
      return GetCursorPos(out cursor) && GetWindowRect(pane, out bounds) &&
        (cursor.X < bounds.Left || cursor.X >= bounds.Right || cursor.Y < bounds.Top || cursor.Y >= bounds.Bottom);
    }

    private void OnInputEvent(IntPtr hook, uint evt, IntPtr window, int obj, int childId, uint thread, uint time) {
      if (evt == 3) {
        if (!HostIsForeground() || !IsWindowVisible(child) || GetParent(child) != pane) return;
        SetWindowPos(pane, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        Repaint();
        if (lastFocus == IntPtr.Zero || ClickOutsidePane()) return;
        pendingFocus = lastFocus;
        if (SetTimer(pane, FocusTimer, 45, restoreFocus) == UIntPtr.Zero) pendingFocus = IntPtr.Zero;
        return;
      }
      if (!HostIsForeground() || GetParent(child) != pane) return;
      IntPtr focus = ForegroundFocus();
      if (OwnsFocus(focus)) lastFocus = focus;
      else if (focus != IntPtr.Zero && pendingFocus == IntPtr.Zero && GetAncestor(focus, 2) == host) lastFocus = IntPtr.Zero;
    }

    private void RestoreFocus(IntPtr window, uint message, UIntPtr timer, uint time) {
      KillTimer(window, timer);
      IntPtr target = pendingFocus;
      pendingFocus = IntPtr.Zero;
      if (target != IntPtr.Zero && HostIsForeground() && IsWindowVisible(child) &&
          GetParent(child) == pane && IsWindow(target) && OwnsFocus(target) &&
          !OwnsFocus(ForegroundFocus()) && !ClickOutsidePane()) {
        uint targetPid;
        uint targetThread = GetWindowThreadProcessId(target, out targetPid);
        bool attached = targetThread != 0 && targetThread != paneThread && AttachThreadInput(paneThread, targetThread, true);
        try {
          SetFocus(target);
        } finally {
          if (attached) AttachThreadInput(paneThread, targetThread, false);
        }
      }
    }

    private void OnLocationChanged(IntPtr hook, uint evt, IntPtr window, int obj, int childId, uint thread, uint time) {
      if (window != child || obj != 0 || childId != 0) return;
      if (evt == 0x8001) { Hide(); return; }
      if (!IsWindowVisible(pane) || GetParent(child) != pane) return;
      RECT expected, current;
      if (!GetWindowRect(pane, out expected) || !GetWindowRect(child, out current)) return;
      if (current.Left == expected.Left && current.Top == expected.Top && current.Right == expected.Right && current.Bottom == expected.Bottom) return;
      SetWindowPos(child, IntPtr.Zero, 0, 0, expected.Right - expected.Left, expected.Bottom - expected.Top, SWP_NOZORDER | SWP_NOACTIVATE);
    }

    public bool Release() {
      if (IsWindow(child) && PidOf(child) == pid) {
        if (GetParent(child) == pane) SetParent(child, IntPtr.Zero);
        if (GetParent(child) == pane) return false;
        // A detached WS_CHILD still reports the desktop as parent until its original style is reapplied.
        SetWindowLongPtr(child, -16, originalStyle);
        SetWindowLongPtr(child, -20, originalExStyle);
        SetWindowPos(child, IntPtr.Zero, 0, 0, 0, 0, 0x0020 | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        if (!SetWindowPlacement(child, ref originalPlacement)) return false;
      }
      PostThreadMessage(paneThread, 0x0012, IntPtr.Zero, IntPtr.Zero);
      return true;
    }
  }

  // Per-Monitor DPI Aware v2 (-4); older PowerShell hosts fall back to System Aware.
  private const int DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4;
  private const int DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE = -3;

  public static string EnableDpiAwareness() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))) return "pmv2";
    } catch { }
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE))) return "pm";
    } catch { }
    try {
      if (SetProcessDPIAware()) return "system";
    } catch { }
    return "none";
  }

  // Thread-level context also returns GetWindowRect / SetWindowPos to physical pixels if the host manifest already set a level.
  private static void Pmv2() {
    try { SetThreadDpiAwarenessContext(new IntPtr(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)); } catch { }
  }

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

  public static string AppIdOf(uint pid) {
    const uint QUERY_LIMITED_INFORMATION = 0x1000;
    IntPtr process = OpenProcess(QUERY_LIMITED_INFORMATION, false, pid);
    if (process == IntPtr.Zero) return "";
    try {
      StringBuilder appId = new StringBuilder(256);
      uint length = (uint)appId.Capacity;
      return GetApplicationUserModelId(process, ref length, appId) == 0 ? appId.ToString() : "";
    } finally { CloseHandle(process); }
  }

  public static bool Exists(IntPtr h) { return IsWindow(h); }
  public static bool Visible(IntPtr h) { return IsWindowVisible(h); }
  public static bool Minimized(IntPtr h) { return IsIconic(h); }

  public static int[] RectOf(IntPtr h) {
    Pmv2();
    RECT r;
    GetWindowRect(h, out r);
    return new int[] { r.Left, r.Top, r.Right, r.Bottom };
  }

  public static bool Place(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags) {
    Pmv2();
    return SetWindowPos(h, after, x, y, w, hh, flags);
  }

  public static bool ShowCmd(IntPtr h, int cmd) { return ShowWindow(h, cmd); }
  public static bool RequestClose(IntPtr h) { return PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }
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

$script:dpiMode = 'none'
try { $script:dpiMode = [string][ConcertoWin32]::EnableDpiAwareness() } catch { $script:dpiMode = 'none' }

function Get-WindowInfo([IntPtr]$hwnd, [bool]$withStart = $false) {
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
    processStart = $(if ($withStart -and $proc) { $proc.StartTime.ToFileTimeUtc().ToString() })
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

function Test-DesktopIdentity([uint32]$processId, [string]$appId, [string]$executablePath) {
  if ($appId) { return [ConcertoWin32]::AppIdOf($processId) -eq $appId }
  if (-not $executablePath) { return $false }
  $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
  return $process.Path -eq $executablePath
}

$script:done = $false
$script:embeddings = @{}

function Remove-Embedding([IntPtr]$hwnd) {
  $key = $hwnd.ToInt64()
  $embedding = $script:embeddings[$key]
  if ($null -eq $embedding) { return $true }
  if (-not $embedding.Release()) { return $false }
  $script:embeddings.Remove($key)
  return $true
}

function Invoke-ConcertoRequest([object]$req) {
  $method = [string]$req.method
  $p = $req.params
  switch ($method) {
    'ping' { return @{ ok = $true; pid = $PID; platform = 'win32'; dpi = $script:dpiMode } }

    'findWindow' {
      $appId = [string]$p.appUserModelId
      $executablePath = [string]$p.executablePath
      $desktopIdentity = [bool]($appId -or $executablePath)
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
      if (-not $desktopIdentity -and $wantedPids.Count -eq 0 -and $names.Count -eq 0) {
        return @{ ok = $false; code = 'window_not_found'; detail = 'desktop identity, pids or processNames required' }
      }
      if ($desktopIdentity) {
        $previous = ConvertTo-Hwnd $p.previousHwnd
        if ($previous -ne [IntPtr]::Zero -and [ConcertoWin32]::Exists($previous) -and
            (Test-DesktopIdentity ([ConcertoWin32]::PidOf($previous)) $appId $executablePath)) {
          return @{ ok = $true; window = (Get-WindowInfo $previous $true) }
        }
      }
      $best = $null
      $bestArea = -1
      foreach ($hwnd in [ConcertoWin32]::TopWindows()) {
        if ($desktopIdentity -and (-not (Test-DesktopIdentity ([ConcertoWin32]::PidOf($hwnd)) $appId $executablePath))) { continue }
        $info = Get-WindowInfo $hwnd $desktopIdentity
        if ($info.rect.width -le 0 -or $info.rect.height -le 0) { continue }
        $hit = $desktopIdentity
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

    'embedWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      $hostHwnd = ConvertTo-Hwnd $p.hostHwnd
      if (-not [ConcertoWin32]::Exists($hwnd)) {
        [void](Remove-Embedding $hwnd)
        return @{ ok = $false; code = 'window_not_found' }
      }
      if ($hwnd -eq $hostHwnd -or (-not [ConcertoWin32]::Exists($hostHwnd)) -or
          [ConcertoWin32]::PidOf($hostHwnd) -ne [uint32]$p.hostPid -or
          [ConcertoWin32]::PidOf($hwnd) -ne [uint32]$p.pid -or
          (-not (Test-DesktopIdentity ([uint32]$p.pid) ([string]$p.appUserModelId) ([string]$p.executablePath)))) {
        return @{ ok = $false; code = 'window_mismatch' }
      }
      $key = $hwnd.ToInt64()
      $embedding = $script:embeddings[$key]
      if ($null -ne $embedding) {
        $ok = $embedding.Layout([int]$p.x,[int]$p.y,[int]$p.width,[int]$p.height)
      } else {
        try {
          $embedding = New-Object 'ConcertoWin32+EmbeddedWindow' -ArgumentList @($hwnd,$hostHwnd)
          $script:embeddings[$key] = $embedding
          $ok = $embedding.Attach([int]$p.x,[int]$p.y,[int]$p.width,[int]$p.height)
        } catch {
          $ok = $false
          [Console]::Error.WriteLine($_.Exception.Message)
        }
      }
      if ($ok) { return @{ ok = $true; window = (Get-WindowInfo $hwnd) } }
      if (-not (Remove-Embedding $hwnd)) { return @{ ok = $false; code = 'detach_failed'; embedded = $true } }
      return @{ ok = $false; code = 'embed_failed'; detail = '无法将桌面 App 放入原生容器' }
    }

    'positionWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      if ($null -ne $p.restore -and $p.restore -ne $false) {
        if ([ConcertoWin32]::Minimized($hwnd)) { [void][ConcertoWin32]::ShowCmd($hwnd, 9) }
      }
      $hostHwnd = ConvertTo-Hwnd $p.hostHwnd
      $hostValid = ($hostHwnd -ne [IntPtr]::Zero) -and [ConcertoWin32]::Exists($hostHwnd)
      $after = [ConcertoWin32]::HWND_TOP
      $flags = [uint32]([ConcertoWin32]::SWP_NOACTIVATE -bor [ConcertoWin32]::SWP_SHOWWINDOW)
      if ($p.topMost -eq $true) {
        # Legacy compatibility only; window_docker no longer passes topMost.
        $after = [ConcertoWin32]::HWND_TOPMOST
      } elseif ($null -ne $p.insertAfterHwnd) {
        $after = ConvertTo-Hwnd $p.insertAfterHwnd
        $flags = [uint32]($flags -bor [ConcertoWin32]::SWP_NOOWNERZORDER)
      } else {
        $flags = [uint32]($flags -bor [ConcertoWin32]::SWP_NOOWNERZORDER)
      }
      $ok = [ConcertoWin32]::Place($hwnd, $after, [int]$p.x, [int]$p.y, [int]$p.width, [int]$p.height, $flags)
      $zOrder = 'top'
      if ($ok -and $hostValid -and $p.topMost -ne $true) {
        # Host-linked Z-order: place the Concerto host window directly below the docked window.
        # Result: clicking Concerto keeps the docked window over the canvas, while Alt+Tab to other apps covers both.
        $hostFlags = [uint32]([ConcertoWin32]::SWP_NOMOVE -bor [ConcertoWin32]::SWP_NOSIZE -bor [ConcertoWin32]::SWP_NOACTIVATE)
        [void][ConcertoWin32]::Place($hostHwnd, $hwnd, 0, 0, 0, 0, $hostFlags)
        $zOrder = 'host_below'
      }
      return @{ ok = [bool]$ok; zOrder = $zOrder; window = (Get-WindowInfo $hwnd) }
    }

    'hideWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if (-not [ConcertoWin32]::Exists($hwnd)) {
        [void](Remove-Embedding $hwnd)
        return @{ ok = $false; code = 'window_not_found' }
      }
      $embedding = $script:embeddings[$hwnd.ToInt64()]
      if ($null -ne $embedding) {
        $embedding.Hide()
        return @{ ok = $true; mode = 'hide'; hwnd = [int64]$hwnd }
      }
      $mode = 'hide'
      if ($null -ne $p.mode) { $mode = [string]$p.mode }
      $cmd = 0
      if ($mode -eq 'minimize') { $cmd = 2 }
      $ok = [ConcertoWin32]::ShowCmd($hwnd, $cmd)
      return @{ ok = [bool]$ok; mode = $mode; hwnd = [int64]$hwnd }
    }

    'restoreWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($script:embeddings.ContainsKey($hwnd.ToInt64())) {
        if (Remove-Embedding $hwnd) { return @{ ok = $true } }
        return @{ ok = $false; code = 'detach_failed' }
      }
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) { return @{ ok = $false; code = 'window_not_found' } }
      # Restore contract: clear TOPMOST first, then restore the window and original rect; never leave a global topmost residue.
      $detachFlags = [uint32]([ConcertoWin32]::SWP_NOMOVE -bor [ConcertoWin32]::SWP_NOSIZE -bor [ConcertoWin32]::SWP_NOACTIVATE)
      try { [void][ConcertoWin32]::Place($hwnd, [ConcertoWin32]::HWND_NOTOPMOST, 0, 0, 0, 0, $detachFlags) } catch { }
      [void][ConcertoWin32]::ShowCmd($hwnd, 9)
      if ($null -ne $p.rect) {
        $flags = [uint32]([ConcertoWin32]::SWP_NOACTIVATE -bor [ConcertoWin32]::SWP_NOZORDER)
        [void][ConcertoWin32]::Place($hwnd, [ConcertoWin32]::HWND_TOP, [int]$p.rect.x, [int]$p.rect.y, [int]$p.rect.width, [int]$p.rect.height, $flags)
      }
      return @{ ok = $true; window = (Get-WindowInfo $hwnd) }
    }

    'closeWindow' {
      $hwnd = ConvertTo-Hwnd $p.hwnd
      if ($hwnd -eq [IntPtr]::Zero -or (-not [ConcertoWin32]::Exists($hwnd))) {
        return @{ ok = $false; code = 'window_not_found' }
      }
      $processId = [ConcertoWin32]::PidOf($hwnd)
      if ($processId -ne [uint32]$p.pid -or
          ($p.appUserModelId -and [ConcertoWin32]::AppIdOf($processId) -ne $p.appUserModelId)) {
        return @{ ok = $false; code = 'window_mismatch' }
      }
      $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
      if ($null -eq $process) { return @{ ok = $false; code = 'window_not_found' } }
      if (($p.processName -and $process.ProcessName -ne $p.processName) -or
          ($p.executablePath -and $process.Path -ne $p.executablePath)) {
        return @{ ok = $false; code = 'window_mismatch' }
      }
      $started = $process.StartTime.ToFileTimeUtc().ToString()
      if ($p.processStart -and $started -ne $p.processStart) { return @{ ok = $false; code = 'window_not_found' } }
      if ($script:embeddings.ContainsKey($hwnd.ToInt64())) {
        if (-not (Remove-Embedding $hwnd)) { return @{ ok = $false; code = 'detach_failed' } }
      } elseif ($p.rect -or (-not [ConcertoWin32]::Visible($hwnd))) {
        $null = Invoke-ConcertoRequest @{ method = 'restoreWindow'; params = $p }
      }
      if ([ConcertoWin32]::RequestClose($hwnd)) { return @{ ok = $true; process = @{ pid = $processId; started = $started } } }
      return @{ ok = $false; code = 'close_failed' }
    }

    'quitProcess' {
      if (-not ($p.started -or $p.executablePath)) { return @{ ok = $false; code = 'invalid' } }
      $process = Get-Process -Id ([int]$p.pid) -ErrorAction SilentlyContinue
      if ($null -eq $process) { return @{ ok = $true } }
      $started = $process.StartTime.ToFileTimeUtc()
      if ($p.started -and $started -ne [long]$p.started) { return @{ ok = $true } }
      if ($p.executablePath -and $process.Path -ne $p.executablePath) { return @{ ok = $false; code = 'window_mismatch' } }
      if ($process.WaitForExit(900)) { return @{ ok = $true } }
      foreach ($window in [ConcertoWin32]::TopWindows()) {
        if ([ConcertoWin32]::PidOf($window) -eq $p.pid) { return @{ ok = $false; code = 'visible_window' } }
      }
      $status = [ConcertoWin32]::QuitDesktopProcess($process.Id, $started)
      if ($process.WaitForExit(800)) { return @{ ok = $true } }
      return @{ ok = $false; code = 'process_still_running'; status = $status }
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
foreach ($embeddedHwnd in @($script:embeddings.Keys)) {
  [void](Remove-Embedding ([IntPtr][long]$embeddedHwnd))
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
    writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8')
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

  const request = (method, params = {}, timeoutMs = requestTimeoutMs) => new Promise((resolve, reject) => {
    let proc
    try { proc = ensure() } catch (error) {
      reject(error)
      return
    }
    const id = String(nextId++)
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`win32 bridge timeout: ${method}`))
    }, timeoutMs)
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
    writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8')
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

  const call = async (method, params = {}, timeoutMs) => {
    if (!supported || !active) return { ok: false, code: 'unsupported', detail: 'win32 bridge unavailable on this platform' }
    const out = await active.request(method, params, timeoutMs)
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

    async findWindow({ pids = [], processNames = [], appUserModelId = '', executablePath = '', previousHwnd = null } = {}) {
      if (appUserModelId) return call('findWindow', { appUserModelId, previousHwnd })
      if (executablePath) return call('findWindow', { executablePath, previousHwnd })
      const pidList = Array.isArray(pids) ? pids.map((value) => Number(value)).filter(Number.isInteger) : []
      const nameList = Array.isArray(processNames) ? processNames.map((value) => String(value).trim()).filter(Boolean) : []
      if (pidList.length === 0 && nameList.length === 0) {
        return { ok: false, code: 'window_not_found', detail: 'pids or processNames required' }
      }
      return call('findWindow', { pids: pidList, processNames: nameList })
    },

    async embedWindow({ hwnd, pid, appUserModelId, executablePath, hostHwnd, hostPid, x, y, width, height }) {
      if (active?.kind === 'exec') return { ok: false, code: 'unsupported' }
      if (width <= 0 || height <= 0) return { ok: false, code: 'invalid_rect' }
      return call('embedWindow', { hwnd, pid, appUserModelId, executablePath, hostHwnd, hostPid, x, y, width, height })
    },

    async positionWindow({ hwnd, x, y, width, height, restore = true, topMost = false, insertAfterHwnd = null, hostHwnd = null } = {}) {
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
        ...(hostHwnd ? { hostHwnd: Number(hostHwnd) } : {}),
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

    async closeWindow({ hwnd, pid, processStart, appUserModelId, processName, executablePath, rect } = {}) {
      if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || !Number.isSafeInteger(pid) || pid <= 0) {
        return { ok: false, code: 'invalid', detail: 'hwnd and pid required' }
      }
      return call('closeWindow', { hwnd, pid, processStart, appUserModelId, processName, executablePath, rect })
    },

    async quitProcess(process) {
      return call('quitProcess', process, 45_000)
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
