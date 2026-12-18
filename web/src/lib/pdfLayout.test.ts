import { describe, expect, it } from 'vitest'
import { canvasDensity, fitScale, MAX_CANVAS_PIXELS, pageAt, stepZoom, ZOOM_MAX, ZOOM_MIN } from './pdfLayout'

describe('the size a PDF page is drawn at', () => {
  it('fills a narrow column', () => {
    expect(fitScale(595, 360) * 595).toBeCloseTo(360)
  })
  it('is not blown up past one and a half of its real size in a wide one', () => {
    expect(fitScale(595, 3000)).toBeCloseTo((96 / 72) * 1.5)
  })
  it('is the real size while nothing is known', () => {
    expect(fitScale(0, 500)).toBeCloseTo(96 / 72)
    expect(fitScale(595, 0)).toBeCloseTo(96 / 72)
    expect(fitScale(NaN, 500)).toBeCloseTo(96 / 72)
  })
})

describe('zoom', () => {
  it('steps there and back to the same value', () => {
    expect(stepZoom(stepZoom(1, 1), -1)).toBe(1)
    expect(stepZoom(stepZoom(1, -1), 1)).toBe(1)
  })
  it('stays within its limits', () => {
    let z = 1
    for (let i = 0; i < 40; i++) z = stepZoom(z, 1)
    expect(z).toBe(ZOOM_MAX)
    for (let i = 0; i < 40; i++) z = stepZoom(z, -1)
    expect(z).toBe(ZOOM_MIN)
  })
})

describe('the density of a canvas', () => {
  it('is the screen density for a page of ordinary size', () => {
    expect(canvasDensity(800, 1100, 2)).toBe(2)
    expect(canvasDensity(800, 1100, 0)).toBe(1)
  })
  it('is lowered so that the canvas stays under the limit', () => {
    const d = canvasDensity(3000, 4000, 3)
    expect(d).toBeLessThan(3)
    expect(3000 * d * 4000 * d).toBeLessThanOrEqual(MAX_CANVAS_PIXELS * 1.0001)
  })
})

describe('the page at a place', () => {
  const bottoms = [100, 200, 300]
  it('is the first one that ends below it', () => {
    expect(pageAt(bottoms, 0)).toBe(1)
    expect(pageAt(bottoms, 99)).toBe(1)
    expect(pageAt(bottoms, 100)).toBe(2)
    expect(pageAt(bottoms, 250)).toBe(3)
  })
  it('is the last one past the end, and none without pages', () => {
    expect(pageAt(bottoms, 5000)).toBe(3)
    expect(pageAt([], 10)).toBe(0)
  })
})
