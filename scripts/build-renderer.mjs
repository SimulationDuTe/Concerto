/**
 * 渲染器构建：packages/concerto-ui → dist/renderer
 *
 * 产物：
 *   dist/renderer/index.html   入口（含 <!--CONCERTO_BOOT--> 注入点）
 *   dist/renderer/app.js       React 单包（react/react-dom 已内联，离线可用）
 *   dist/renderer/theme.css    首屏主题变量（--dsw-* 等宿主变量的桌面回落）
 *   dist/renderer/vendor/rough.js / focusgroup.js  懒加载分块
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import esbuild from 'esbuild'
import { DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, HOST_FALLBACK_CSS_VARS } from '../packages/concerto-core/domain/theme_contrast.mjs'

const root = resolve(import.meta.dirname, '..')
const uiDir = join(root, 'packages', 'concerto-ui')
const outDir = join(root, 'dist', 'renderer')
const vendorOut = join(outDir, 'vendor')

const focusgroupVendor = {
  name: 'concerto-focusgroup-vendor',
  setup(build) {
    build.onResolve({ filter: /^@microsoft\/focusgroup-polyfill$/ }, () => ({
      path: './vendor/focusgroup.js',
      external: true,
    }))
  },
}

function clean() {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(vendorOut, { recursive: true })
}

async function buildApp() {
  await esbuild.build({
    entryPoints: [join(uiDir, 'main.jsx')],
    outfile: join(outDir, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.jsx': 'jsx' },
    define: { 'process.env.NODE_ENV': '"production"' },
    legalComments: 'none',
    sourcemap: false,
    plugins: [focusgroupVendor],
    logLevel: 'warning',
  })
}

async function buildVendor() {
  await esbuild.build({
    entryPoints: [join(uiDir, 'vendor', 'rough-chunk.js')],
    outfile: join(vendorOut, 'rough.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  })
  await esbuild.build({
    entryPoints: [join(uiDir, 'vendor', 'focusgroup-chunk.js')],
    outfile: join(vendorOut, 'focusgroup.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  })
}

function themeTokensOf(palette) {
  return {
    '--dsw-alias-bg-base': palette.bgBase,
    '--dsw-alias-bg-layer-1': palette.bgLayer1,
    '--dsw-alias-bg-layer-2': palette.bgLayer2,
    '--dsw-alias-bg-layer-3': palette.bgLayer3,
    '--dsw-alias-bg-module-platform': palette.bgLayer2,
    '--dsw-alias-label-primary': palette.textPrimary,
    '--dsw-alias-label-secondary': palette.textSecondary,
    '--dsw-alias-label-tertiary': palette.textTertiary,
    '--dsw-alias-border-l1': palette.borderColor,
    '--dsw-alias-border-l2': palette.borderColor,
    '--dsw-alias-border-l3': palette.borderStrong,
    '--dsw-alias-brand-primary': palette.textPrimary,
    '--dsw-alias-state-business-primary': palette.accent,
    '--dsw-alias-state-success-primary': palette.done,
    '--dsw-alias-state-warn-primary': palette.warn,
    '--dsw-alias-state-error-primary': palette.error,
    '--dsw-alias-state-done-primary': palette.review,
    '--cc-fb-bg-base': palette.bgBase,
    '--cc-fb-bg-layer-1': palette.bgLayer1,
    '--cc-fb-bg-layer-2': palette.bgLayer2,
    '--cc-fb-bg-layer-3': palette.bgLayer3,
    '--cc-fb-text-primary': palette.textPrimary,
    '--cc-fb-text-secondary': palette.textSecondary,
    '--cc-fb-text-tertiary': palette.textTertiary,
    '--cc-fb-border-subtle': palette.borderColor,
    '--cc-fb-border': palette.borderColor,
    '--cc-fb-border-strong': palette.borderStrong,
    '--cc-fb-accent': palette.accent,
    '--cc-fb-done': palette.done,
    '--cc-fb-warn': palette.warn,
    '--cc-fb-error': palette.error,
    '--cc-fb-review': palette.review,
  }
}

function writeShell() {
  const formatVars = (map) => Object.entries(map).map(([name, value]) => `  ${name}: ${value};`).join('\n')
  const lightVars = { ...HOST_FALLBACK_CSS_VARS, ...themeTokensOf(DEFAULT_LIGHT_THEME) }
  const darkVars = themeTokensOf(DEFAULT_DARK_THEME)
  writeFileSync(
    join(outDir, 'theme.css'),
    [
      '/* 桌面首屏主题令牌：与 theme_contrast.mjs 保持一致，html[data-theme="dark"] 自动切换暗色 */',
      `:root {\n  color-scheme: light;\n${formatVars(lightVars)}\n}`,
      `html[data-theme="dark"] {\n  color-scheme: dark;\n${formatVars(darkVars)}\n}`,
      'html, body { background: var(--cc-fb-bg-base); color: var(--cc-fb-text-primary); }',
      '',
    ].join('\n'),
    'utf8',
  )
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8')
  writeFileSync(join(outDir, 'index.html'), html, 'utf8')
}

clean()
await buildApp()
await buildVendor()
writeShell()
console.log(`[build:renderer] ${outDir}`)
