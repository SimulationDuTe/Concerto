/**
 * Electron 预加载桥：只暴露桌面工作台需要的窄接口，渲染进程拿不到 Node。
 */
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('concertoDesktop', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
  pickDirectory: () => ipcRenderer.invoke('concerto:pick-directory'),
  reportDockRect: (payload) => ipcRenderer.send('concerto:dock-rect', payload),
  dockAgent: (payload) => ipcRenderer.invoke('concerto:dock-agent', payload),
  hideDocked: () => ipcRenderer.invoke('concerto:hide-docked'),
  launchAgent: (payload) => ipcRenderer.invoke('concerto:launch-agent', payload),
  setTitleBarTheme: (payload) => ipcRenderer.invoke('concerto:set-titlebar-theme', payload),
  desktopInfo: () => ipcRenderer.invoke('concerto:desktop-info'),
})
