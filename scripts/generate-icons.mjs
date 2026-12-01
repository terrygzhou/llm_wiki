/**
 * Generate the PWA icon set (EYWA-53 §7) from a deterministic vector-ish
 * drawing — no external rasterizer. Outputs PNG files under public/icons/.
 *
 * Mark: rounded-square dark tile with an open-book glyph (white pages,
 * center spine). Maskable variant adds 20% safe-zone padding.
 */
import { deflateSync } from "node:zlib"
import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const SIZES = [48, 72, 96, 128, 144, 192, 512]
const OUT_DIR = new URL("../public/icons/", import.meta.url).pathname
mkdirSync(OUT_DIR, { recursive: true })

// CRC32 table
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, "ascii")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([len, typeBuf, data, crc])
}
function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  const idat = deflateSync(raw, { level: 9 })
  return Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))])
}

function roundedRectContains(x, y, size, radius) {
  const r = radius
  const inX = x >= r && x <= size - r
  const inY = y >= r && y <= size - r
  if (inX && inY) return true
  const corners = [
    [r, r], [size - r, r], [r, size - r], [size - r, size - r],
  ]
  for (const [cx, cy] of corners) {
    const dx = x - cx
    const dy = y - cy
    if (dx * dx + dy * dy <= r * r) return true
  }
  return false
}

function drawIcon(size, { maskable = false } = {}) {
  const px = Buffer.alloc(size * size * 4)
  const radius = maskable ? 0 : Math.round(size * 0.22)
  // Safe zone: maskable glyphs stay within 80% of the canvas (20% padding).
  const safe = maskable ? 0.6 : 0.52
  const glyphW = size * safe
  const glyphH = size * safe * 0.78
  const cx = size / 2
  const cy = size / 2
  const left = cx - glyphW / 2
  const right = cx + glyphW / 2
  const top = cy - glyphH / 2
  const bottom = cy + glyphH / 2
  const spine = cx - 1

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4
      if (maskable) {
        // Maskable: full-bleed background (no rounded corners), glyph in safe zone.
        px[idx] = 0x17; px[idx + 1] = 0x17; px[idx + 2] = 0x17; px[idx + 3] = 0xff
      } else {
        if (!roundedRectContains(x + 0.5, y + 0.5, size, radius)) {
          px[idx + 3] = 0
          continue
        }
        px[idx] = 0x17; px[idx + 1] = 0x17; px[idx + 2] = 0x17; px[idx + 3] = 0xff
      }
      // Open-book glyph: two page rectangles with a center spine.
      const inBook = x >= left && x <= right && y >= top && y <= bottom
      if (inBook) {
        const isSpine = Math.abs(x - spine) <= Math.max(1, size * 0.012)
        const isPage = !isSpine
        if (isPage) {
          px[idx] = 0xfa; px[idx + 1] = 0xfa; px[idx + 2] = 0xfa; px[idx + 3] = 0xff
        } else {
          px[idx] = 0x17; px[idx + 1] = 0x17; px[idx + 2] = 0x17; px[idx + 3] = 0xff
        }
        // Page line detail (thin darker rule near the top of each page).
        const pageLineY = top + glyphH * 0.22
        if (isPage && Math.abs(y - pageLineY) <= Math.max(1, size * 0.008)) {
          px[idx] = 0x17; px[idx + 1] = 0x17; px[idx + 2] = 0x17; px[idx + 3] = 0xff
        }
      }
    }
  }
  return encodePng(size, size, px)
}

for (const size of SIZES) {
  const png = drawIcon(size)
  writeFileSync(join(OUT_DIR, `icon-${size}.png`), png)
  console.log(`icon-${size}.png (${png.length} bytes)`)
}
// Maskable 512 (20% safe zone)
const maskable = drawIcon(512, { maskable: true })
writeFileSync(join(OUT_DIR, "icon-maskable-512.png"), maskable)
console.log(`icon-maskable-512.png (${maskable.length} bytes)`)
// Apple touch icon 180 (solid, no transparency)
const apple = drawIcon(180)
writeFileSync(join(OUT_DIR, "apple-touch-icon.png"), apple)
console.log(`apple-touch-icon.png (${apple.length} bytes)`)
