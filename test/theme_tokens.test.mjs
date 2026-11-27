import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  resolveReadableSurfaceAndInk,
  contrastRatio,
  relativeLuminance,
} from '../packages/concerto-core/domain/theme_contrast.mjs'
import { TEAM_CSS } from '../packages/concerto-ui/styles.js'
import { WORKBENCH_CSS } from '../packages/concerto-ui/styles_workbench.js'

function walkStyleFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walkStyleFiles(p))
    else if (p.endsWith('.js') || p.endsWith('.jsx')) out.push(p)
  }
  return out
}

test('zero hardcoded color literals, opaque menu header fill, or hardcoded px typography across packages/concerto-ui', () => {
  const clientDir = resolve('packages/concerto-ui')
  const files = walkStyleFiles(clientDir)
  assert.ok(files.length >= 10, 'expected UI JS/JSX files')

  const forbidden = []
  for (const file of files) {
    if (file.includes(`${join('vendor', '')}`)) continue
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, idx) => {
      if (/#[0-9a-fA-F]{3,8}\b/.test(line)) forbidden.push(`${file}:${idx + 1}: hex color literal -> ${line.trim()}`)
      if (/\brgba?\s*\(/.test(line)) forbidden.push(`${file}:${idx + 1}: rgb/rgba color literal -> ${line.trim()}`)
      if (/--dsw-alias-menu-group-header-fill/.test(line)) forbidden.push(`${file}:${idx + 1}: opaque menu header token -> ${line.trim()}`)
      if (/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(line)) forbidden.push(`${file}:${idx + 1}: hardcoded font-size px -> ${line.trim()}`)
      if (/\bfontSize\s*:\s*\d+/.test(line) && !file.endsWith('MemberSprite.js')) {
        forbidden.push(`${file}:${idx + 1}: hardcoded numeric fontSize -> ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(forbidden, [], `Found forbidden hardcoded style literals:\n${forbidden.join('\n')}`)
})

test('mounted CSS is 100% host-tokenized and covers glass, accent, borders, focus, radii, and typography', () => {
  const css = `${TEAM_CSS}\n${WORKBENCH_CSS}`
  assert.ok(css.includes('#concerto-team-css') === false)
  assert.ok(css.includes('.concerto-surface'), 'tokens must stay scoped to .concerto-surface')
  assert.ok(css.includes('.cc-workbench'), 'desktop workbench shell must ship its layout')
  const requiredTokens = [
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-specific-menu',
    '--dsw-menu-backdrop-filter',
    '--dsw-corner-shape',
    '--ds-transition-duration',
    '--ds-ease-in-out',
    '--dsw-alias-bg-module-platform',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-settings-card-stroke',
    '--dsw-mask-blur',
    '--dsw-elevation-soft',
    '--dsw-elevation-panel',
    '--dsw-elevation-prominent',
    '--dsw-radius-sm',
    '--dsw-radius-md',
    '--dsw-radius-lg',
  ]
  for (const token of requiredTokens) {
    assert.ok(css.includes(token), `mounted CSS must reference ${token}`)
  }
})

test('extreme theme+wallpaper contrast solver guarantees >=4.5:1 text & light export coherence', () => {
  const darkOnLightWp = resolveReadableSurfaceAndInk({
    isLight: false,
    isGlass: true,
    bgBase: 'transparent',
    bgLayer1: 'color(srgb 0.0509804 0.0823529 0.141176 / 0.268822)',
    bgLayer2: 'color(srgb 0.0509804 0.082353 0.141176 / 0.28558)',
    wallpaperUnderlay: 'rgb(245, 248, 255)',
    textPrimary: '#ffffff',
    textSecondary: '#cfd3d6',
    textTertiary: '#adb2b8',
    accent: '#67DCE7',
    accentInk: '#0f1115',
  })
  assert.equal(darkOnLightWp.contrastMetrics.surfaceRescued, true)
  assert.ok(darkOnLightWp.contrastMetrics.primaryRatio >= 4.5)
  assert.ok(darkOnLightWp.cssVars['--cc-contrast-card-bg'])

  const lightCollision = resolveReadableSurfaceAndInk({
    isLight: true,
    isGlass: true,
    bgBase: 'transparent',
    bgLayer1: 'color(srgb 0.223529 0.247059 0.298039 / 0.24561)',
    bgLayer2: 'color(srgb 0.223529 0.247059 0.298039 / 0.2629)',
    wallpaperUnderlay: 'rgb(19, 58, 88)',
    textPrimary: '#ffffff',
    textSecondary: '#fafafa',
    textTertiary: '#75e6f5',
    hostTextPrimary: '#0f1115',
    accent: '#67DCE7',
    accentInk: '#0f1115',
  })
  assert.ok(lightCollision.contrastMetrics.primaryRatio >= 4.5)
  assert.ok(lightCollision.contrastMetrics.accentTextRatio >= 4.5)
  assert.ok(lightCollision.contrastMetrics.onAccentRatio >= 4.5)
  assert.ok(relativeLuminance(lightCollision.exportTheme.bgLayer1) > 0.7, 'light mode SVG export must stay light')
  assert.ok(contrastRatio(lightCollision.exportTheme.textPrimary, lightCollision.exportTheme.bgLayer1) >= 4.5)
})
