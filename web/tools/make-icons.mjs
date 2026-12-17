// Draws the app icons (public/*.png) from public/favicon.svg with the
// Chromium that Playwright installed. Run once after changing the icon:
//   node tools/make-icons.mjs
// The results are committed; the build does not run this.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const svg = fs.readFileSync(path.join(pub, 'favicon.svg'), 'utf8')
const BG = '#4f46e5' // the icon's own background

// `scale` is the part of the canvas the drawing takes. A maskable icon and
// the iOS icon are cropped by the system, so they are full-bleed: the
// background fills the square and the drawing sits in the safe middle.
const icons = [
  { name: 'icon-192.png', size: 192, scale: 1, bleed: false },
  { name: 'icon-512.png', size: 512, scale: 1, bleed: false },
  { name: 'icon-maskable-512.png', size: 512, scale: 0.8, bleed: true },
  { name: 'apple-touch-icon.png', size: 180, scale: 0.86, bleed: true },
]

const browser = await chromium.launch()
for (const icon of icons) {
  const page = await browser.newPage({ viewport: { width: icon.size, height: icon.size }, deviceScaleFactor: 1 })
  const inner = Math.round(icon.size * icon.scale)
  // Full-bleed icons drop the rounded corners of the drawing's own square.
  const art = icon.bleed ? svg.replace(/ rx="[^"]*"/, '') : svg
  await page.setContent(
    `<body style="margin:0;width:${icon.size}px;height:${icon.size}px;display:flex;align-items:center;justify-content:center;background:${icon.bleed ? BG : 'transparent'}">` +
      `<div style="width:${inner}px;height:${inner}px">${art.replace('<svg ', '<svg width="100%" height="100%" ')}</div></body>`,
  )
  await page.screenshot({ path: path.join(pub, icon.name), omitBackground: !icon.bleed })
  await page.close()
  console.log(icon.name)
}
await browser.close()
