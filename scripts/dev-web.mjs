/**
 * 浏览器调试入口：构建渲染器后在回环地址起桌面前端，供普通浏览器 / Playwright 直接访问。
 * 用法：npm run dev:web（可选 --port=4321）
 */
import { exec } from 'node:child_process'
import { platform } from 'node:os'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

const portArg = process.argv.find((arg) => arg.startsWith('--port='))
const port = portArg ? Number(portArg.split('=')[1]) : 0

const server = await createDesktopServer({ port: Number.isInteger(port) ? port : 0, discovery: {} })
console.log(`[dev:web] Concerto 桌面工作台 → ${server.url}`)
console.log('[dev:web] Ctrl+C 退出；数据落在 ~/.concerto/desktop')

const open = process.argv.includes('--no-open')
  ? null
  : (platform() === 'win32' ? `start "" "${server.url}"` : (platform() === 'darwin' ? `open "${server.url}"` : `xdg-open "${server.url}"`))
if (open) exec(open, () => {})

const shutdown = async () => {
  await server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
