#!/usr/bin/env node
/**
 * 应用图标生成（Phase 5）。
 *
 * 仓库不手搓二进制图标：用纯 Node（zlib）现场画一张 256×256 PNG，供 electron-builder
 * 的 `win.icon` 使用（NSIS / Portable 都会自动转 ico）。
 *   npm run icon:build   →  build/icon.png
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'

const SIZE = 256

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData), 0)
  return Buffer.concat([length, typeAndData, crc])
}

/** 生成 RGBA 像素：深色底 + 靛蓝渐变环 + 中心圆点。 */
export function drawIcon(size = SIZE) {
  const pixels = Buffer.alloc(size * size * 4)
  const center = (size - 1) / 2
  const ringOuter = size * 0.36
  const ringInner = size * 0.27
  const dotRadius = size * 0.11
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - center
      const dy = y - center
      const distance = Math.sqrt(dx * dx + dy * dy)
      const t = (x + y) / (2 * size)
      let r = Math.round(15 + 30 * t)
      let g = Math.round(17 + 45 * t)
      let b = Math.round(21 + 90 * t)
      let a = 255
      const rounded = Math.max(Math.abs(dx), Math.abs(dy)) > size * 0.47
      if (rounded) a = 0
      const onRing = distance <= ringOuter && distance >= ringInner
      const onDot = distance <= dotRadius
      if (onRing) {
        r = Math.round(96 + 80 * t)
        g = Math.round(132 + 60 * t)
        b = 235
      }
      if (onDot) {
        r = 236
        g = 240
        b = 255
      }
      const offset = (y * size + x) * 4
      pixels[offset] = r
      pixels[offset + 1] = g
      pixels[offset + 2] = b
      pixels[offset + 3] = a
    }
  }
  return pixels
}

export function encodePng(size = SIZE, pixels = drawIcon(size)) {
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0 // filter: none
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

export function writeIcon(targetPath = join(resolve(import.meta.dirname, '..'), 'build', 'icon.png')) {
  mkdirSync(resolve(targetPath, '..'), { recursive: true })
  const png = encodePng()
  writeFileSync(targetPath, png)
  return { path: targetPath, bytes: png.length }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).endsWith('make-icon.mjs')
if (invokedDirectly) {
  const out = writeIcon()
  process.stdout.write(`[icon] ${out.path} (${out.bytes} bytes)\n`)
}
